set -euo pipefail

checkout=$1
branch=${2:-}
repo=${3:-}
[ -n "$branch" ] && [ -n "$repo" ] || exit 0

tab_label=${branch#*/}
[ -n "$tab_label" ] || tab_label=$branch

rex=${WT_REX_BIN:-}
if [ -z "$rex" ]; then
  if rex=$(command -v rex 2>/dev/null); then
    :
  elif [ -x "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex" ]; then
    rex="/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex"
  else
    exit 0
  fi
fi

# Worktrunk starts post-remove hooks before background removal finishes. Wait
# for the checkout to disappear, but never close a tab if it remains.
deadline=$((SECONDS + ${WT_REX_REMOVE_TIMEOUT:-120}))
while [ -e "$checkout" ]; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    printf 'wt-remove-rex: checkout still exists, leaving tab open: %s\n' "$checkout" >&2
    exit 1
  fi
  sleep 0.25
done

# Do not autostart Rex when it is not running.
sessions=$("$rex" --autostart=false ls --json 2>/dev/null) || exit 0
session_ids=$(printf '%s\n' "$sessions" | "$jq" -r --arg label "$repo" '
  .sessions[]?
  | select(.label == $label)
  | .session_id
')
while IFS= read -r session_id; do
  [ -n "$session_id" ] || continue
  view=$("$rex" --autostart=false session inspect "$session_id" --json 2>/dev/null) || continue
  window_ids=$(printf '%s\n' "$view" | "$jq" -r --arg label "$tab_label" '
    .windows[]?
    | select(.label == $label)
    | .window_id
  ')
  while IFS= read -r window_id; do
    [ -n "$window_id" ] || continue
    # Do not close a tab if the checkout was recreated during lookup.
    [ ! -e "$checkout" ] || exit 0
    "$rex" --autostart=false window close -s "$session_id" "$window_id" >/dev/null
  done <<< "$window_ids"
done <<< "$session_ids"
