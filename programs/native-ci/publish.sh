#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ $JOB =~ ^[0-9a-f]{32}$ && $REVISION =~ ^[0-9a-f]{40}$ ]]
[[ $VERSION =~ ^[0-9]{1,5}\.[0-9]{1,2}\.[0-9]{1,2}-rc\.([1-9][0-9]{0,3})$ ]]
number=${BASH_REMATCH[1]}
set -- /artifacts/"$JOB"/*/manifest.json
[[ $# == 1 && -f $1 && ! -L $1 ]]
cd "$(dirname "$1")"
[[ ${PWD##*/} =~ ^[0-9a-f]{32}$ ]]
[[ $APPLICATION =~ ^[a-z][a-z0-9-]{0,22}[a-z0-9]$ ]]
jq -e --arg app "$APPLICATION" --arg platform "$PLATFORM" '
  .[$app] | .distribution.forgejo == true and (.platforms | has($platform))' <<<"$NATIVE_CI_APPS" >/dev/null
jq -e --arg app "$APPLICATION" --arg id "$JOB" --arg sha "$REVISION" --arg attempt "${PWD##*/}" --arg version "$VERSION" --arg platform "$PLATFORM" --argjson number "$number" '
  .application==$app and .platform==$platform and .id==$id and .attempt==$attempt and
  .revision==$sha and .version==$version and .number==$number' manifest.json >/dev/null
dir=$(mktemp -d /tmp/publish.XXXXXXXX)
trap 'rm -rf "$dir"; rm -f /private/token' EXIT
case "$PLATFORM" in
  android|android-tv|macos)
    ext=apk
    if [[ $PLATFORM == macos ]]; then ext=zip; fi
    file="$APPLICATION-$PLATFORM-$VERSION-$number.$ext"
    [[ $SIGNED =~ ^[a-f0-9]{64}$ && -f signed/$file && ! -L signed/$file ]]
    cp "signed/$file" "$dir/$file"
    jq -cn --arg file "$file" --arg sum "$SIGNED" '{($file):$sum}' > "$dir/sha256.json"
    ;;
  arch|debian|windows|appimage)
    prefix=$APPLICATION
    if [[ $PLATFORM == arch || $PLATFORM == debian ]]; then
      prefix=$(jq -er --arg app "$APPLICATION" '.[$app].packageName // $app' <<<"$NATIVE_CI_APPS")
      [[ $prefix =~ ^[a-z][a-z0-9-]{0,22}[a-z0-9]$ ]]
    fi
    jq -e '.files|type=="object" and length>0 and length<=2' manifest.json >/dev/null
    jq -c '.files' manifest.json > "$dir/sha256.json"
    while IFS= read -r file; do
      [[ $file =~ ^$prefix[_.A-Za-z0-9~-]+$ && -f $file && ! -L $file ]]
      cp "$file" "$dir/$file"
    done < <(jq -r '.files|keys[]' manifest.json)
    ;;
  *) exit 1 ;;
esac
args=(--application "$APPLICATION" --dir "$dir" --platform "$PLATFORM" --version "$VERSION" --revision "$REVISION")
publish-rc "${args[@]}" --dry-run
[[ ${MODE:-} == publish ]] || exit 0
jq -cn --rawfile jwt /jwt/token --arg role "$ROLE" '{$jwt,$role}' |
  curl -fsS --max-time 20 -H 'Content-Type: application/json' --data-binary @- "$BAO/v1/auth/$AUTH/login" |
  jq -er '"X-Vault-Token: "+(.auth.client_token // error("login failed"))' |
  curl -fsS --max-time 20 -H @- "$BAO/v1/$KEY_PATH" |
  jq -erj '.data.data.token | select(type=="string" and length>0)' > /private/token
publish-rc "${args[@]}" --token-file /private/token
if [[ $APPLICATION == beamspeak ]]; then
  jq -cj . "$dir/sha256.json" > "$(results.digests.path)"
fi
