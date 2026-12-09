#!/bin/sh
set -u
cd "$(dirname "$0")/.." || exit 2
pattern='innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML|document\.write'
found=$(grep -rEn "$pattern" src | grep -v '^src/shared-components/about/RichText.tsx:')
if [ -n "$found" ]; then
  echo "$found"
  echo "no html sinks outside RichText.tsx: render text through React (docs/csp.md)" >&2
  exit 1
fi
