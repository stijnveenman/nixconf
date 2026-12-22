"""Test post-remove cleanup with a fake Herdr, including a real temporary Git repo."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/wt-remove.sh"
REX_SCRIPT = Path(__file__).resolve().parents[1] / "scripts/wt-remove-rex.sh"


class RemoveHookTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.log = self.root / "calls"
        self.data = self.root / "workspaces.json"
        self.herdr = self.root / "herdr"
        self.herdr.write_text("""#!/bin/bash
printf '%s\\n' "$*" >> "$CALLS"
if [ "$1 $2" = 'workspace list' ]; then
  [ "${FAIL_LIST:-0}" = 0 ] || exit 1
  /bin/cat "$WORKSPACES"
fi
""")
        self.herdr.chmod(0o755)
        self.env = os.environ | {"CALLS": str(self.log), "WORKSPACES": str(self.data)}
        self.wrapper = self.root / "hook"
        self.wrapper.write_text(
            f'#!/bin/bash\nherdr="{self.herdr}"\njq="{shutil.which("jq")}"\n'
            + SCRIPT.read_text()
        )
        self.wrapper.chmod(0o755)

    def workspace_data(self, path):
        self.data.write_text(json.dumps({"result": {"workspaces": [
            {"workspace_id": "w-root", "worktree": {"checkout_path": str(path), "is_linked_worktree": False}},
            {"workspace_id": "w-feature", "worktree": {"checkout_path": str(path), "is_linked_worktree": True}},
            {"workspace_id": "w-other", "worktree": {"checkout_path": str(path) + "-other", "is_linked_worktree": True}},
            {"workspace_id": "w-plain", "worktree": None},
        ]}}))

    def calls(self):
        return self.log.read_text().splitlines() if self.log.exists() else []

    def run_hook(self, path, **env):
        return subprocess.run([self.wrapper, str(path)], env=self.env | env, capture_output=True)

    def test_exact_linked_workspace_only(self):
        path = self.root / "checkout with spaces"
        self.workspace_data(path)
        self.assertEqual(self.run_hook(path).returncode, 0)
        self.assertEqual(self.calls(), ["workspace list", "workspace close w-feature"])

    def test_recreated_checkout_is_left_alone(self):
        path = self.root / "checkout"
        path.mkdir()
        self.workspace_data(path)
        result = self.run_hook(path, WT_HERDR_REMOVE_TIMEOUT="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b"checkout still exists", result.stderr)
        self.assertEqual(self.calls(), [])

    def test_waits_for_background_removal(self):
        path = self.root / "checkout"
        path.mkdir()
        self.workspace_data(path)
        process = subprocess.Popen([self.wrapper, str(path)], env=self.env,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.addCleanup(lambda: process.kill() if process.poll() is None else None)
        time.sleep(0.5)
        self.assertIsNone(process.poll())
        self.assertEqual(self.calls(), [])
        path.rmdir()
        _, stderr = process.communicate(timeout=10)
        self.assertEqual(process.returncode, 0, stderr)
        self.assertEqual(self.calls(), ["workspace list", "workspace close w-feature"])

    def test_no_match_and_server_failure(self):
        path = self.root / "checkout"
        self.workspace_data(self.root / "different")
        self.assertEqual(self.run_hook(path).returncode, 0)
        self.assertEqual(self.calls(), ["workspace list"])
        self.assertNotEqual(self.run_hook(path, FAIL_LIST="1").returncode, 0)
        self.assertNotIn("workspace close", "\n".join(self.calls()))

    def test_worktrunk_post_remove(self):
        repo = self.root / "repo"
        repo.mkdir()
        def git(*args):
            subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True)
        git("init", "-b", "main")
        git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "initial")
        checkout = self.root / "feature checkout"
        git("worktree", "add", "-b", "feature", str(checkout))
        # Git/Worktrunk and Herdr report canonical paths (e.g. /private/var on macOS).
        self.workspace_data(checkout.resolve())
        config = self.root / "config.toml"
        config.write_text(f'[post-remove]\nherdr = "{self.wrapper} {{{{ worktree_path }}}}"\n')
        subprocess.run(["wt", "--config", str(config), "-C", str(repo), "remove", "--foreground", "feature"],
                       check=True, env=self.env, capture_output=True)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and "workspace close w-feature" not in self.calls():
            time.sleep(0.05)
        self.assertFalse(checkout.exists())
        self.assertEqual(self.calls(), ["workspace list", "workspace close w-feature"])

    def test_worktrunk_background_remove_from_worktree(self):
        repo = self.root / "repo"
        repo.mkdir()
        def git(*args):
            subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True)
        git("init", "-b", "main")
        git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "initial")
        checkout = self.root / "feature checkout"
        git("worktree", "add", "-b", "feature", str(checkout))
        self.workspace_data(checkout.resolve())
        config = self.root / "config.toml"
        config.write_text(f'[post-remove]\nherdr = "{self.wrapper} {{{{ worktree_path }}}}"\n')
        subprocess.run(["wt", "--config", str(config), "remove", "--no-delete-branch"],
                       cwd=checkout, check=True, env=self.env, capture_output=True)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and "workspace close w-feature" not in self.calls():
            time.sleep(0.05)
        self.assertFalse(checkout.exists())
        self.assertEqual(self.calls(), ["workspace list", "workspace close w-feature"])


class RexRemoveHookTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.log = self.root / "calls"
        self.data = self.root / "sessions.json"
        self.windows = self.root / "windows.json"
        self.rex = self.root / "rex"
        self.rex.write_text("""#!/bin/bash
printf '%s\\n' "$*" >> "$CALLS"
if [ "$1 $2 $3" = '--autostart=false ls --json' ]; then
  [ "${FAIL_LIST:-0}" = 0 ] || exit 1
  /bin/cat "$SESSIONS"
elif [ "$1 $2 $3" = '--autostart=false session inspect' ]; then
  /bin/cat "$WINDOWS"
fi
""")
        self.rex.chmod(0o755)
        self.env = os.environ | {
            "CALLS": str(self.log),
            "SESSIONS": str(self.data),
            "WINDOWS": str(self.windows),
            "WT_REX_BIN": str(self.rex),
        }
        self.wrapper = self.root / "hook-rex"
        self.wrapper.write_text(
            f'#!/bin/bash\njq="{shutil.which("jq")}"\n' + REX_SCRIPT.read_text()
        )
        self.wrapper.chmod(0o755)

    def session_data(self):
        self.data.write_text(json.dumps({"sessions": [
            {"session_id": "session:repo", "label": "repo"},
            {"session_id": "session:other", "label": "other-repo"},
        ]}))
        self.windows.write_text(json.dumps({"windows": [
            {"window_id": "window:main", "label": "main"},
            {"window_id": "window:demo", "label": "demo"},
            {"window_id": "window:other", "label": "demo-other"},
        ]}))

    def calls(self):
        return self.log.read_text().splitlines() if self.log.exists() else []

    def run_hook(self, path, branch, repo="repo", **env):
        return subprocess.run(
            [self.wrapper, str(path), branch, repo], env=self.env | env, capture_output=True
        )

    def test_exact_branch_tab_in_repo_session_only(self):
        path = self.root / "checkout"
        self.session_data()
        self.assertEqual(self.run_hook(path, "feat/demo", "repo").returncode, 0)
        self.assertEqual(self.calls(), [
            "--autostart=false ls --json",
            "--autostart=false session inspect session:repo --json",
            "--autostart=false window close -s session:repo window:demo",
        ])

    def test_existing_checkout_is_left_alone(self):
        path = self.root / "checkout"
        path.mkdir()
        self.session_data()
        result = self.run_hook(path, "feat/demo", "repo", WT_REX_REMOVE_TIMEOUT="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b"checkout still exists", result.stderr)
        self.assertEqual(self.calls(), [])

    def test_server_not_running_exits_cleanly(self):
        path = self.root / "checkout"
        self.session_data()
        self.assertEqual(self.run_hook(path, "feat/demo", "repo", FAIL_LIST="1").returncode, 0)
        self.assertEqual(self.calls(), ["--autostart=false ls --json"])

    def test_worktrunk_post_remove_rex(self):
        repo = self.root / "repo"
        repo.mkdir()
        def git(*args):
            subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True)
        git("init", "-b", "main")
        git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "initial")
        checkout = self.root / "feature checkout"
        git("worktree", "add", "-b", "feat/demo", str(checkout))
        self.session_data()
        config = self.root / "config.toml"
        config.write_text(
            f'[post-remove]\nrex = "{self.wrapper} {{{{ worktree_path }}}} {{{{ branch }}}} {{{{ repo }}}}"\n'
        )
        subprocess.run(
            ["wt", "--config", str(config), "-C", str(repo), "remove", "--foreground", "feat/demo"],
            check=True, env=self.env, capture_output=True,
        )
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and "--autostart=false window close -s session:repo window:demo" not in self.calls():
            time.sleep(0.05)
        self.assertFalse(checkout.exists())
        self.assertEqual(self.calls(), [
            "--autostart=false ls --json",
            "--autostart=false session inspect session:repo --json",
            "--autostart=false window close -s session:repo window:demo",
        ])


if __name__ == "__main__":
    unittest.main()
