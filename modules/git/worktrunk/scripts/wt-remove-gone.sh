set -euo pipefail

usage() {
  printf 'usage: wt remove-gone [--force] [--foreground] [--dry] [--yes]\n\n'
  printf 'Remove worktrees whose upstream branch was merged and deleted (gone).\n\n'
  printf '  -f, --force   remove dirty worktrees and delete unmerged branches\n'
  printf '  --foreground  block until each removal completes\n'
  printf '  -n, --dry     list worktrees that would be removed\n'
  printf '  -y, --yes     skip confirmation prompt\n'
}

opts=()
dry_run=false
assume_yes=false
for arg in "$@"; do
  case $arg in
    -f | --force) opts+=(--force --force-delete) ;;
    --foreground) opts+=(--foreground) ;;
    -n | --dry) dry_run=true ;;
    -y | --yes) assume_yes=true ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done

# Prune deleted remote branches so their local upstreams report as gone.
"$git" fetch --all --prune --quiet

# Linked worktrees on a branch, with the current worktree last so removing it
# happens after every other removal.
branches=$("$wt" list --minimal --format=json | "$jq" -r '
  [.items[] | select(.worktree != null and .worktree.main == false and .branch != null)]
  | sort_by(.worktree.current)
  | .[].branch
')

gone=()
while IFS= read -r branch; do
  [ -n "$branch" ] || continue
  track=$("$git" for-each-ref --format='%(upstream:track)' "refs/heads/$branch")
  [ "$track" = "[gone]" ] && gone+=("$branch")
done <<<"$branches"

if [ "${#gone[@]}" -eq 0 ]; then
  printf 'No worktrees with a gone upstream.\n'
  exit 0
fi

if "$dry_run"; then
  for branch in "${gone[@]}"; do
    printf 'Would remove %s (upstream gone)\n' "$branch"
  done
  exit 0
fi

if ! "$assume_yes"; then
  printf 'Worktrees to remove (upstream gone):\n'
  for branch in "${gone[@]}"; do
    printf '  %s\n' "$branch"
  done
  printf 'Remove %d worktree(s)? [Y/n] ' "${#gone[@]}"
  if ! IFS= read -r reply; then
    printf '\nAborted.\n'
    exit 1
  fi
  case $reply in
    "" | [yY] | [yY][eE][sS]) ;;
    *)
      printf 'Aborted.\n'
      exit 0
      ;;
  esac
fi

status=0
for branch in "${gone[@]}"; do
  printf 'Removing %s (upstream gone)\n' "$branch"
  "$wt" remove ${opts[@]+"${opts[@]}"} "$branch" || status=1
done
exit "$status"
