#!/bin/sh
set -u
cd "$(dirname "$0")/.." || exit 2
bad=0
check() {
  if grep -rEn "$1" src index.html tailwind.config.ts; then
    echo "$2" >&2
    bad=1
  fi
}
check "(^|[\"'[:space:]:])shadow-|box-shadow[[:space:]]*:" "no box shadows (.cursor/rules/no-box-shadow.mdc)"
check "(^|[\"'[:space:]])ring(-[a-z0-9]+)?([\"'[:space:]]|$)" "no rings"
check "[[:space:]]title=" "no title=, use Tooltip (.cursor/rules/tooltips.mdc)"
check "<select" "no native select"
check "(^|[\"'[:space:]])z-|z-index" "no hardcoded z-index (.cursor/rules/window-stacking.mdc)"
check "^[[:space:]]*//|/\\*[[:space:]]" "no code comments (.cursor/rules/no-comments.mdc)"
exit "$bad"
