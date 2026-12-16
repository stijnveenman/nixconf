set -euo pipefail

checkout=$1
branch=${2:-}
[ -n "$branch" ] || exit 0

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
# for the checkout to disappear, but never kill a session if it remains.
deadline=$((SECONDS + ${WT_REX_REMOVE_TIMEOUT:-120}))
while [ -e "$checkout" ]; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    printf 'wt-remove-rex: checkout still exists, leaving session open: %s\n' "$checkout" >&2
    exit 1
  fi
  sleep 0.25
done

# Do not autostart Rex when it is not running.
sessions=$("$rex" --autostart=false ls --json 2>/dev/null) || exit 0
ids=$(printf '%s\n' "$sessions" | "$jq" -r --arg label "$branch" '
  .sessions[]?
  | select(.label == $label)
  | .session_id
')
while IFS= read -r id; do
  [ -n "$id" ] || continue
  # Do not kill a session if the checkout was recreated during lookup.
  [ ! -e "$checkout" ] || exit 0
  "$rex" --autostart=false session kill "$id" >/dev/null
done <<< "$ids"
