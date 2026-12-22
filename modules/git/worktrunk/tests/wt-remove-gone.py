"""Test wt-remove-gone confirmation, --dry, and --yes behavior."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/wt-remove-gone.sh"


class RemoveGoneTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.log = self.root / "calls"
        self.items = self.root / "wt-list.json"

        self.fake_wt = self.root / "wt"
        self.fake_wt.write_text("""#!/bin/bash
printf 'wt %s\\n' "$*" >> "$CALLS"
if [ "$1" = "list" ]; then
  /bin/cat "$WT_LIST"
fi
""")
        self.fake_wt.chmod(0o755)

        self.fake_git = self.root / "git"
        self.fake_git.write_text("""#!/bin/bash
printf 'git %s\\n' "$*" >> "$CALLS"
if [ "$1" = "for-each-ref" ]; then
  case "$3" in
    refs/heads/feat/gone-*) printf '[gone]\\n' ;;
    *) printf '\\n' ;;
  esac
fi
""")
        self.fake_git.chmod(0o755)

        self.wrapper = self.root / "wt-remove-gone"
        self.wrapper.write_text(
            f'#!/bin/bash\nwt="{self.fake_wt}"\ngit="{self.fake_git}"\njq="{shutil.which("jq")}"\n'
            + SCRIPT.read_text()
        )
        self.wrapper.chmod(0o755)
        self.env = os.environ | {"CALLS": str(self.log), "WT_LIST": str(self.items)}
        self.set_worktrees([
            {"branch": "main", "worktree": {"main": True, "current": False}},
            {"branch": "feat/gone-a", "worktree": {"main": False, "current": False}},
            {"branch": "feat/active", "worktree": {"main": False, "current": False}},
            {"branch": "feat/gone-current", "worktree": {"main": False, "current": True}},
        ])

    def set_worktrees(self, items):
        self.items.write_text(json.dumps({"items": items}))

    def calls(self):
        return self.log.read_text().splitlines() if self.log.exists() else []

    def run_script(self, *args, stdin=b""):
        return subprocess.run(
            [self.wrapper, *args],
            input=stdin,
            env=self.env,
            capture_output=True,
        )

    def test_dry_never_prompts_or_removes(self):
        res = self.run_script("--dry")
        self.assertEqual(res.returncode, 0, res.stderr)
        out = res.stdout.decode()
        self.assertIn("Would remove feat/gone-a (upstream gone)", out)
        self.assertIn("Would remove feat/gone-current (upstream gone)", out)
        self.assertNotIn("[Y/n]", out)
        self.assertFalse(any(c.startswith("wt remove") for c in self.calls()))

    def test_dry_with_yes_still_does_nothing(self):
        res = self.run_script("--dry", "--yes")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertNotIn("[Y/n]", res.stdout.decode())
        self.assertFalse(any(c.startswith("wt remove") for c in self.calls()))

    def test_yes_skips_confirmation_and_removes(self):
        res = self.run_script("--yes")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertNotIn("[Y/n]", res.stdout.decode())
        self.assertIn("wt remove feat/gone-a", self.calls())
        self.assertIn("wt remove feat/gone-current", self.calls())

    def test_confirm_yes_lists_and_removes(self):
        res = self.run_script(stdin=b"y\n")
        self.assertEqual(res.returncode, 0, res.stderr)
        out = res.stdout.decode()
        self.assertIn("feat/gone-a", out)
        self.assertIn("feat/gone-current", out)
        self.assertIn("Remove 2 worktree(s)? [Y/n] ", out)
        self.assertIn("wt remove feat/gone-a", self.calls())
        self.assertIn("wt remove feat/gone-current", self.calls())

    def test_confirm_no_aborts_without_removing(self):
        res = self.run_script(stdin=b"n\n")
        self.assertEqual(res.returncode, 0, res.stderr)
        out = res.stdout.decode()
        self.assertIn("Remove 2 worktree(s)? [Y/n] ", out)
        self.assertIn("Aborted.", out)
        self.assertFalse(any(c.startswith("wt remove") for c in self.calls()))

    def test_confirm_empty_defaults_to_yes(self):
        res = self.run_script(stdin=b"\n")
        self.assertEqual(res.returncode, 0, res.stderr)
        out = res.stdout.decode()
        self.assertIn("Remove 2 worktree(s)? [Y/n] ", out)
        self.assertIn("wt remove feat/gone-a", self.calls())
        self.assertIn("wt remove feat/gone-current", self.calls())

    def test_confirm_eof_aborts_nonzero(self):
        res = self.run_script(stdin=b"")
        self.assertEqual(res.returncode, 1, res.stderr)
        self.assertIn("Aborted.", res.stdout.decode())
        self.assertFalse(any(c.startswith("wt remove") for c in self.calls()))

    def test_no_gone_branches_does_not_prompt(self):
        self.set_worktrees([
            {"branch": "main", "worktree": {"main": True, "current": False}},
            {"branch": "feat/active", "worktree": {"main": False, "current": False}},
        ])
        res = self.run_script(stdin=b"")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("No worktrees with a gone upstream.", res.stdout.decode())
        self.assertNotIn("[Y/n]", res.stdout.decode())


if __name__ == "__main__":
    unittest.main()
