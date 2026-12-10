#!/bin/sh
set -e
srv="${PAGES_SRV:-/srv}"
dist="${PAGES_DIST:-/dist}"
keep_releases="${PAGES_KEEP_RELEASES:-20}"
releases="$srv/.releases"
cd "$srv"
tmp="$(mktemp -d "$srv/.publish-XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
if [ ! -d "$releases" ]; then
  mkdir -p "$releases"
  if [ -d assets ]; then
    find assets -type f > "$releases/0-previous"
  fi
fi
cp -a "$dist"/. "$tmp"/
(cd "$tmp" && find . -type f ! -path ./index.html) | while read -r f; do
  mkdir -p "$(dirname "$f")"
  mv -f "$tmp/$f" "$f"
done
mv -f "$tmp/index.html" index.html
last="$(ls "$releases" | sed -n 's/^\([0-9][0-9]*\)-.*/\1/p' | sort -n | tail -1)"
seq=$(( ${last:-0} + 1 ))
build="$(sed -n 's/.*"build":"\([^"]*\)".*/\1/p' "$dist/version.json" 2>/dev/null | tr -c 'A-Za-z0-9._\n-' '_')"
(cd "$dist" && find assets -type f) > "$tmp/current"
cp "$tmp/current" "$releases/$seq-${build:-release}"
ls "$releases" | sort -t- -k1,1nr | awk -v keep="$keep_releases" 'NR > keep' | while read -r r; do
  rm -f "$releases/$r"
done
cat "$tmp/current" "$releases"/* | sort -u > "$tmp/keep"
find . -path "./${tmp##*/}" -prune -o -path ./.releases -prune -o -type f -print | sed 's#^\./##' | while read -r f; do
  case "$f" in
    assets/*) grep -qxF "$f" "$tmp/keep" || rm -f "$f" ;;
    *) [ -e "$dist/$f" ] || rm -f "$f" ;;
  esac
done
echo "pages published: $(find "$srv/assets" -type f | wc -l) assets, last $(ls "$releases" | wc -l) releases kept"
