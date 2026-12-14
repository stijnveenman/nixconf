---
name: worktree
description: Create a new git worktree and launch a Pi agent in Herdr using `wt start`. Use only when the user explicitly asks to create or start a new worktree.
---

# worktree (`wt start`)

Use this skill **only** when the user explicitly asks for a new worktree. Never create a worktree on your own initiative. Act as a dispatcher: do not modify or switch branches in the current checkout, and stop once `wt start` finishes.

## How creating a worktree works

`wt start` (`programs/wt-start`) runs the full setup end-to-end:

1. Resolves the primary repository root from the working directory, so running inside an existing worktree still nests the new Herdr workspace under the main repo.
2. Runs `wt switch --no-cd` in the user's interactive login shell (so `nix`, `direnv`, and `git-crypt` filters apply) to create or check out the worktree at worktrunk's configured path:
   - Passes `--create` when `<BRANCH>` does not exist locally (`refs/heads/<BRANCH>`), or switches to it if it already exists.
   - With `--pr <NUMBER>`, fetches the PR head (including forks) via worktrunk's `pr:<NUMBER>` target.
3. Opens the worktree workspace in Herdr, splits a new right-hand pane (without stealing focus unless `-f` is passed), and starts a Pi agent (`pi-<pane_id>`) there — waiting up to 5 minutes if shell init (e.g. `direnv`) is busy.
4. When given a prompt, waits until Pi finishes startup (`π - ` title) and sends the prompt, returning as soon as the agent enters `working`.

## CLI usage

```text
wt start [OPTIONS] <BRANCH|--pr <NUMBER>>
```

Either `<BRANCH>` or `--pr <NUMBER>` is required on the CLI.

- `--base <BASE>`: Base ref to branch from (worktrunk shortcuts like `pr:123` work; conflicts with `--pr`). Defaults to worktrunk's default branch.
- `--pr <NUMBER>`: Start from pull request `<NUMBER>`'s head branch.
- `--fix`: Prompt the agent to fix failed CI checks on the PR, push, and disable auto-merge (requires `--pr`, conflicts with `--prompt-file`; `-p` appends extra steering).
- `-p, --prompt <PROMPT>` / `--prompt-file <FILE>`: Initial prompt for Pi (mutually exclusive).
- `-m, --model <MODEL>`: Model for Pi.
- `-e, --effort <EFFORT>`: Thinking effort (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`).
- `-w, --working-dir <DIR>`: Target another repository directory instead of `cd`ing.
- `-f, --focus`: Focus the new Herdr pane.

## Dispatch rules

1. **Branch name**: If the user didn't give `<BRANCH>` or `--pr`, choose `<prefix>/<words>` (`prefix` in `feature`, `fix`, `chore`, `docs`, `refactor`, `test`, `perf`, `ci`, `build`; 2–5 lowercase hyphenated words; never include Jira ticket keys). Check `git show-ref --verify --quiet refs/heads/<branch>` and append `-2`, `-3`, … if taken so an existing local branch isn't reused.
2. **Prompt**: The new Pi session has no conversation history — include relevant context from the current chat (including any Jira ticket keys or links). Use repo-relative paths for repo files and absolute paths for external files (screenshots, temp files). For multi-line prompts, write a temp file, pass `--prompt-file`, and remove it after `wt start` exits.
3. **Execution**: Allow a ~300s command timeout for `direnv`/startup. Run multiple `wt start` calls in parallel when asked for multiple worktrees. If `wt start` fails with `could not confirm prompt delivery`, do **not** re-run blindly — the prompt may already have been sent; report it to the user first.
4. **Report**: Tell the user the branch, checkout path, and Herdr workspace/pane output by `wt start`.
