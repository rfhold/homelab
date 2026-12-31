#!/bin/sh
set -eu
export HOME=/tmp GNUPGHOME=/tmp/gnupg GIT_TERMINAL_PROMPT=0
touch /work/verified
if [ $# = 0 ]; then
  mkdir -m 700 "$GNUPGHOME"
  gpg --batch --no-autostart --import /config/signers.asc
  succeeded=0
  while read -r app platforms; do
    if sh "$0" "$app" "$platforms" </dev/null; then
      succeeded=$((succeeded+1))
    else
      echo "Verification failed: $app" >&2
    fi
  done < /config/targets
  test "$succeeded" -gt 0
  exit 0
fi
app=$1
repo=https://git.holdenitdown.net/rfhold/$app.git
git ls-remote --refs --tags "$repo" 'refs/tags/v*-rc.*-*' > /tmp/refs
test -s /tmp/refs || exit 0
git init -q "/tmp/checkout-$app"
cd "/tmp/checkout-$app"
git fetch -q --no-tags "$repo" refs/heads/main:refs/remotes/origin/main
while read -r object ref; do
  tag=${ref#refs/tags/}
  printf '%s\n' "$tag" | grep -Eq '^v(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]?)\.(0|[1-9][0-9]?)-rc\.[1-9][0-9]{0,3}-(android|android-tv|tvos|ios|macos|arch|debian|windows|appimage)$' || continue
  platform=${tag#*-rc.*-}
  case " $2 " in *" $platform "*) ;; *) continue ;; esac
  git fetch -q --no-tags "$repo" "$ref:$ref"
  test "$(git show-ref --verify --hash "$ref")" = "$object" || continue
  test "$(git cat-file -t "$object")" = tag || continue
  test "$(git for-each-ref --format='%(tag)' "$ref")" = "$tag" || continue
  git verify-tag "$object" || continue
  revision=$(git rev-parse --verify "$object^{commit}")
  git merge-base --is-ancestor "$revision" refs/remotes/origin/main || continue
  printf '%s %s %s\n' "$revision" "$tag" "$app" >> /work/verified
done < /tmp/refs
