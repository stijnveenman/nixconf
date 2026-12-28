---
name: worktree
description: Create a new git worktree and launch a Pi agent in Rex using `wt start`. Use only when the user explicitly asks to create or start a new worktree.
---

# worktree (`wt start`)

Use this skill **only** when the user explicitly asks for a new worktree. Never create a worktree on your own initiative. Act as a dispatcher: do not modify or switch branches in the current checkout, and stop once `wt start` finishes.

## How creating a worktree works

`wt start` (`programs/wt-start`) runs the full setup end-to-end:

1. Resolves the repository name from the working directory via git.
2. Runs `wt switch --no-cd` in the user's interactive login shell (so `nix`, `direnv`, and `git-crypt` filters apply) to create or check out the worktree at worktrunk's configured path:
   - Passes `--create` when `<BRANCH>` does not exist locally (`refs/heads/<BRANCH>`), or switches to it if it already exists.
   - With `--pr <NUMBER>`, fetches the PR head (including forks) via worktrunk's `pr:<NUMBER>` target.
3. Opens (or reuses) a Rex session named after the repository with a tab named after the branch (without its prefix), splits a right-hand pane (without stealing focus unless `-f` is passed), and starts Pi via `direnv exec . pi` with any model/thinking/prompt flags.

## CLI usage

```text
wt start [OPTIONS] <BRANCH|--pr <NUMBER>>
```

Either `<BRANCH>` or `--pr <NUMBER>` is required on the CLI.

- `--base <BASE>`: Base ref to branch from (worktrunk shortcuts like `pr:123` work; conflicts with `--pr`). When creating a new branch without `--base`, `wt start` fetches `origin`'s default branch (falling back to `main`) and uses `origin/<default-branch>`.
- `--pr <NUMBER>`: Start from pull request `<NUMBER>`'s head branch.
- `--fix`: Prompt the agent to fix failed CI checks on the PR, push, and disable auto-merge (requires `--pr`, conflicts with `--prompt-file`; `-p` appends extra steering).
- `-p, --prompt <PROMPT>` / `--prompt-file <FILE>`: Initial prompt for Pi (mutually exclusive).
- `-m, --model <MODEL>`: Model for Pi.
- `-e, --effort <EFFORT>`: Thinking effort (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`).
- `-w, --working-dir <DIR>`: Target another repository directory instead of `cd`ing.
- `-f, --focus`: Focus the new Rex pane and switch to its session.

## Dispatch rules

1. **Base branch**: When creating a new branch without `--base` or `--pr`, `wt start` automatically fetches `origin`'s default branch (falling back to `main`) and branches from `origin/<default-branch>`. Only pass `--base` when the user specifies a different base ref.
2. **Branch name**: If the user didn't give `<BRANCH>` or `--pr`, choose `<prefix>/<words>` (`prefix` in `feature`, `fix`, `chore`, `docs`, `refactor`, `test`, `perf`, `ci`, `build`; 2–5 lowercase hyphenated words; never include Jira ticket keys). Check `git show-ref --verify --quiet refs/heads/<branch>` and append `-2`, `-3`, … if taken so an existing local branch isn't reused.
3. **Prompt**: The new Pi session has no conversation history — include relevant context from the current chat (including any Jira ticket keys or links). Use repo-relative paths for repo files and absolute paths for external files (screenshots, temp files). For multi-line prompts, write a temp file, pass `--prompt-file`, and remove it after `wt start` exits.
4. **Execution**: Allow a ~300s command timeout for `direnv`/startup. Run multiple `wt start` calls in parallel when asked for multiple worktrees. If `wt start` fails with `could not confirm prompt delivery`, do **not** re-run blindly — the prompt may already have been sent; report it to the user first.
5. **Report**: Tell the user the branch, checkout path, and Rex session/block output by `wt start`.
