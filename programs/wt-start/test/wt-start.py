"""Exercise wt-start with fake tools; never create worktrees or launch agents."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


SCRIPT = Path(__file__).resolve().parents[1] / "target/release/wt-start"
MOCK = '''#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
name = Path(sys.argv[0]).name
args = sys.argv[1:]
with open(os.environ["CALLS"], "a") as log:
    log.write(json.dumps([name, *args]) + "\\n")
if name == "git":
    if args[0] == "show-ref":
        sys.exit(0 if os.environ.get("EXISTING") else 1)
    if args[0] == "rev-parse":
        print(os.environ.get("GIT_COMMON_DIR_MOCK", "/tmp/airport-control/.git"))
    sys.exit(0)
if name == "wt":
    if os.environ.get("FAIL_WT"):
        sys.exit(1)
    print(json.dumps({"path": "/tmp/checkouts/feature one"}))
elif name == "rex":
    if args == ["ls", "--json"]:
        sessions = []
        if os.environ.get("EXISTING_REX_SESSION"):
            sessions.append({
                "session_id": "session:existing",
                "label": os.environ["EXISTING_REX_SESSION"],
            })
        print(json.dumps({"sessions": sessions}))
    elif args == ["session", "inspect", "--json"]:
        if os.environ.get("NO_CURRENT_REX_SESSION"):
            print("ambiguous session", file=sys.stderr)
            sys.exit(1)
        print(json.dumps({"session_id": "session:current"}))
    elif args[:2] == ["session", "inspect"]:
        windows = [
            {"window_id": "window:1", "label": "main", "focused_block_id": "block:old"},
        ]
        if os.environ.get("EXISTING_REX_WINDOW"):
            windows.append({
                "window_id": "window:2",
                "label": os.environ["EXISTING_REX_WINDOW"],
                "focused_block_id": "block:existing-tab",
            })
        print(json.dumps({
            "session_id": args[2],
            "active_window_id": windows[-1]["window_id"],
            "windows": windows,
        }))
    elif args[:2] == ["session", "move"]:
        if os.environ.get("FAIL_MOVE"):
            print("cannot move session", file=sys.stderr)
            sys.exit(1)
        print("{}")
    elif args[:1] == ["new"]:
        print(json.dumps({
            "session_id": "session:new",
            "initial_windows": [{"window_id": "window:1", "block_ids": ["block:root"]}],
        }))
    elif args[:1] == ["split"]:
        if os.environ.get("FAIL_START"):
            sys.exit(1)
        print(json.dumps({"block_ids": ["block:pi"]}))
    elif args[:2] == ["window", "new"]:
        print(json.dumps({"window_id": "window:new", "block_ids": ["block:win-root"]}))
    elif args[:2] == ["do", "session.select"] and os.environ.get("FAIL_SELECT"):
        print("remote control disabled", file=sys.stderr)
        sys.exit(1)
    else:
        print("{}")
elif args[:2] == ["worktree", "list"]:
    print(json.dumps({"result": {"source": {"repo_root": "/tmp/primary repo"}}}))
elif args[:2] == ["worktree", "open"]:
    print(json.dumps({"result": {"workspace": {"workspace_id": "w1"},
                                 "root_pane": {"pane_id": "w1:p1"}}}))
elif args[:2] == ["pane", "split"]:
    print(json.dumps({"result": {"pane": {"pane_id": "w1:p2"}}}))
elif args[:2] == ["agent", "start"] and os.environ.get("FAIL_START"):
    sys.exit(1)
elif args[:2] == ["agent", "start"] and os.environ.get("BUSY_STARTS"):
    count_file = Path(os.environ["CALLS"] + ".start-count")
    count = int(count_file.read_text()) if count_file.exists() else 0
    count_file.write_text(str(count + 1))
    if count < int(os.environ["BUSY_STARTS"]):
        print(json.dumps({"error": {"code": "agent_pane_busy"}}), file=sys.stderr)
        sys.exit(1)
    print("{}")
elif args[:2] == ["agent", "get"]:
    if os.environ.get("FAIL_GET"):
        sys.exit(1)
    count_file = Path(os.environ["CALLS"] + ".get-count")
    count = int(count_file.read_text()) if count_file.exists() else 0
    count_file.write_text(str(count + 1))
    pending = count < int(os.environ.get("PENDING_GETS", "0"))
    print(json.dumps({"result": {"agent": {
        "terminal_title_stripped": "pi" if pending else "π - repo",
        "agent_status": "blocked" if os.environ.get("BLOCKED") else "idle"
    }}}))
elif args[:2] == ["agent", "prompt"] and os.environ.get("FAIL_PROMPT"):
    sys.exit(1)
else:
    print("{}")
'''

with tempfile.TemporaryDirectory(prefix="wt-start-test-") as temp:
    root = Path(temp)
    calls = root / "calls.jsonl"
    bindir = root / "bin"
    bindir.mkdir()
    base_env = {
        k: v for k, v in os.environ.items()
        if not k.startswith(("HERDR_", "REX_")) and k != "TERM_PROGRAM"
    }
    base_env.update(CALLS=str(calls), PATH=f"{bindir}:{os.environ['PATH']}")
    herdr_env = dict(base_env, TERM_PROGRAM="herdr", HERDR_PANE_ID="w0:p0")
    rex_env = dict(base_env, TERM_PROGRAM="rex", REX_BLOCK="block:0")
    for name in ("wt", "herdr", "rex", "git", "gh"):
        mock = bindir / name
        mock.write_text(MOCK)
        mock.chmod(0o755)

    def run_with(mux_env, args, **overrides):
        calls.write_text("")
        for suffix in (".get-count", ".start-count", ".key-count"):
            (root / f"calls.jsonl{suffix}").unlink(missing_ok=True)
        result = subprocess.run(
            [str(SCRIPT), *args],
            env=dict(mux_env, **overrides), capture_output=True, text=True,
        )
        return result, [json.loads(line) for line in calls.read_text().splitlines()]

    def run(args, **overrides):
        return run_with(herdr_env, args, **overrides)

    prompt = "Fix 'quotes', $HOME and $(touch /tmp/never-run-wt-test)\nsecond line"
    result, log = run(["feature-one", "--base", "origin/main", "-p", prompt])
    assert result.returncode == 0, result.stderr
    switch = next(call for call in log if call[0] == "wt")
    assert switch == ["wt", "switch", "--no-cd", "--format=json", "--create",
                      "--base", "origin/main", "feature-one"]
    opened = next(call for call in log if call[:3] == ["herdr", "worktree", "open"])
    assert opened == ["herdr", "worktree", "open", "--cwd", "/tmp/primary repo",
                      "--path", "/tmp/checkouts/feature one", "--label", "feature-one", "--no-focus"]
    split = next(call for call in log if call[:3] == ["herdr", "pane", "split"])
    assert split == ["herdr", "pane", "split", "w1:p1", "--direction", "right",
                     "--cwd", "/tmp/checkouts/feature one", "--no-focus"]
    assert ["herdr", "agent", "prompt", "pi-w1-p2", prompt,
            "--wait", "--until", "working", "--timeout", "15000"] in log
    assert not any("--focus" in call or "focus" in call for call in log)

    prompt_file = root / "prompt with spaces.txt"
    file_prompt = prompt + "\n\n"
    prompt_file.write_text(file_prompt)
    result, log = run(["feature-one", "--prompt-file", str(prompt_file)])
    assert result.returncode == 0, result.stderr
    assert ["herdr", "agent", "prompt", "pi-w1-p2", file_prompt,
            "--wait", "--until", "working", "--timeout", "15000"] in log

    empty_file = root / "empty.txt"
    empty_file.write_text("")
    for args in (["feature", "--prompt-file"],
                 ["feature", "--prompt-file", str(root / "missing")],
                 ["feature", "--prompt-file", str(empty_file)],
                 ["feature", "--prompt-file", str(root)],
                 ["feature", "-p", "hello", "--prompt-file", str(prompt_file)],
                 ["feature", "--prompt-file", str(prompt_file), "-p", "hello"]):
        result, log = run(args)
        assert result.returncode != 0, args
        assert not log, log

    result, log = run(["feature-one", "--focus", "-p", "hello"])
    assert result.returncode == 0, result.stderr
    assert log.index(["herdr", "agent", "focus", "pi-w1-p2"]) < next(
        i for i, call in enumerate(log) if call[:3] == ["herdr", "agent", "prompt"])
    assert all("--no-focus" in call for call in log
               if call[:3] in (["herdr", "worktree", "open"], ["herdr", "pane", "split"]))

    result, log = run(["feature-one", "--prompt", "hello"], EXISTING="1")
    assert result.returncode == 0, result.stderr
    assert next(call for call in log if call[0] == "wt") == [
        "wt", "switch", "--no-cd", "--format=json", "feature-one"]

    result, log = run(["feature-one"])
    assert result.returncode == 0, result.stderr
    assert not any(call[:3] == ["herdr", "agent", "prompt"] for call in log)

    for args in ([], ["feature", "--base"], ["feature", "-p"], ["feature", "--bad"],
                 ["feature", "unexpected"]):
        result, log = run(args)
        assert result.returncode != 0, args
        assert not log, log

    result, log = run(["feature", "--base", "pr:123"])
    assert result.returncode == 0, result.stderr
    assert next(call for call in log if call[0] == "wt") == [
        "wt", "switch", "--no-cd", "--format=json", "--create",
        "--base", "pr:123", "feature"]
    assert not any(call[0] == "git" and "pr:123" in call for call in log)

    result, log = run(["feature", "--base", "pr:123"], EXISTING="1")
    assert result.returncode == 0, result.stderr
    assert next(call for call in log if call[0] == "wt") == [
        "wt", "switch", "--no-cd", "--format=json", "--base", "pr:123", "feature"]

    result, log = run(["feature"], FAIL_WT="1")
    assert result.returncode != 0
    assert not any(call[:3] == ["herdr", "worktree", "open"] for call in log)

    result, log = run(["feature", "-p", "hello"], FAIL_START="1")
    assert result.returncode != 0
    assert not any(call[:3] == ["herdr", "agent", "prompt"] for call in log)

    result, log = run(["feature", "-p", "hello"], BUSY_STARTS="2")
    assert result.returncode == 0, result.stderr
    assert "Waiting for shell initialization" in result.stderr
    assert sum(call[:3] == ["herdr", "agent", "start"] for call in log) == 3
    assert log[-1][:3] == ["herdr", "agent", "prompt"]

    result, log = run(["feature", "-p", "hello"], PENDING_GETS="2")
    assert result.returncode == 0, result.stderr
    assert "resolve any project-trust dialog" in result.stderr
    assert sum(call[:3] == ["herdr", "agent", "get"] for call in log) == 3
    assert log[-1][:3] == ["herdr", "agent", "prompt"]

    for failure in ("BLOCKED", "FAIL_GET"):
        result, log = run(["feature", "--prompt", "hello"], **{failure: "1"})
        assert result.returncode != 0, failure
        assert "prompt was not sent" in result.stderr
        assert not any(call[:3] == ["herdr", "agent", "prompt"] for call in log)

    result, log = run(["feature", "-p", "hello"], FAIL_PROMPT="1")
    assert result.returncode != 0
    assert "may already have been sent" in result.stderr
    assert sum(call[:3] == ["herdr", "agent", "prompt"] for call in log) == 1

    # Missing mux environment fails before creating a worktree.
    result, log = run_with(base_env, ["feature"])
    assert result.returncode != 0
    assert "cannot detect terminal multiplexer" in result.stderr
    assert not any(call[0] in ("wt", "herdr", "rex") for call in log)

    # Rex: new repo session uses repo name and strips branch prefix for initial window label.
    result, log = run_with(
        rex_env,
        ["feat/new-thing", "--base", "origin/main", "-m", "anthropic/claude", "-e", "high", "-p", prompt],
    )
    assert result.returncode == 0, result.stderr
    assert not any(call[0] == "herdr" for call in log)
    assert [
        "rex", "new", "airport-control", "--window", "new-thing",
        "--cwd", "/tmp/checkouts/feature one", "--json",
    ] in log
    assert log.index([
        "rex", "new", "airport-control", "--window", "new-thing",
        "--cwd", "/tmp/checkouts/feature one", "--json",
    ]) < log.index(
        ["rex", "session", "move", "session:new", "--after", "session:current"]
    )
    assert [
        "rex", "split", "-s", "session:new", "-b", "block:root", "--split=right",
        "--cwd", "/tmp/checkouts/feature one", "--focus=false", "--interactive", "--json",
        "--", "direnv", "exec", ".", "pi", "--model", "anthropic/claude", "--thinking", "high",
        "--", prompt,
    ] in log
    assert not any(call[:2] == ["rex", "focus"] or call[:2] == ["rex", "do"] for call in log)

    # Rex: skips moving when the current session cannot be determined.
    result, log = run_with(rex_env, ["feature-one"], NO_CURRENT_REX_SESSION="1")
    assert result.returncode == 0, result.stderr
    assert not any(call[:3] == ["rex", "session", "move"] for call in log)

    # Rex: failed session move warns without failing the run.
    result, log = run_with(rex_env, ["feature-one"], FAIL_MOVE="1")
    assert result.returncode == 0, result.stderr
    assert "Could not move Rex session" in result.stderr

    # Rex: --focus focuses the block and selects the session.
    result, log = run_with(rex_env, ["feature-one", "--focus", "-p", "hello"])
    assert result.returncode == 0, result.stderr
    assert log.index(["rex", "focus", "-s", "session:new", "block:pi"]) < log.index(
        ["rex", "do", "session.select", "session_id=session:new"]
    )

    # Rex: failed session.select warns without failing the run.
    result, log = run_with(rex_env, ["feature-one", "--focus", "-p", "hello"], FAIL_SELECT="1")
    assert result.returncode == 0, result.stderr
    assert "Could not switch Rex client" in result.stderr

    # Rex: existing repo session gets a new tab named after stripped branch, then splits pi.
    result, log = run_with(
        rex_env, ["feat/new-thing"], EXISTING_REX_SESSION="airport-control"
    )
    assert result.returncode == 0, result.stderr
    assert not any(call[:2] == ["rex", "new"] for call in log)
    assert not any(call[:3] == ["rex", "session", "move"] for call in log)
    assert [
        "rex", "window", "new", "-s", "session:existing", "new-thing",
        "--cwd", "/tmp/checkouts/feature one", "--focus=false", "--json",
    ] in log
    assert [
        "rex", "split", "-s", "session:existing", "-b", "block:win-root", "--split=right",
        "--cwd", "/tmp/checkouts/feature one", "--focus=false", "--interactive", "--json",
        "--", "direnv", "exec", ".", "pi",
    ] in log

    # Rex: existing repo session + matching tab label reuses that tab and splits beside it.
    result, log = run_with(
        rex_env,
        ["feat/new-thing"],
        EXISTING_REX_SESSION="airport-control",
        EXISTING_REX_WINDOW="new-thing",
    )
    assert result.returncode == 0, result.stderr
    assert not any(call[:2] == ["rex", "new"] for call in log)
    assert not any(call[:3] == ["rex", "window", "new"] for call in log)
    assert [
        "rex", "split", "-s", "session:existing", "-b", "block:existing-tab", "--split=right",
        "--cwd", "/tmp/checkouts/feature one", "--focus=false", "--interactive", "--json",
        "--", "direnv", "exec", ".", "pi",
    ] in log

    # Rex: detects mux from REX_BLOCK even without TERM_PROGRAM.
    result, log = run_with(dict(base_env, REX_BLOCK="block:0"), ["feature-one"])
    assert result.returncode == 0, result.stderr
    assert any(call[0] == "rex" for call in log)

    # Rex: failure modes.
    result, log = run_with(rex_env, ["feature-one"], FAIL_WT="1")
    assert result.returncode != 0
    assert not any(call[0] == "rex" for call in log)

    result, log = run_with(rex_env, ["feature-one", "--focus"], FAIL_START="1")
    assert result.returncode != 0
    assert not any(call[:2] == ["rex", "focus"] for call in log)

print("PASS: herdr and rex creation, mux detection, base selection, pane layout, prompt delivery, existing branches, argument validation and failures")
