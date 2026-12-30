#!/usr/bin/env bash
set -euo pipefail
umask 077
export HOME=/tmp
command -v apksigner >/dev/null
[[ $JOB =~ ^[0-9a-f]{32}$ && $REVISION =~ ^[0-9a-f]{40}$ ]]
set -- /artifacts/"$JOB"/*/manifest.json
[[ $# == 1 && -f $1 ]]
cd "$(dirname "$1")"
case "$PLATFORM" in
  android) package=$PHONE_PACKAGE ;;
  android-tv) package=$TV_PACKAGE ;;
  *) exit 1 ;;
esac
[[ -n $package && $CERTIFICATE =~ ^[a-f0-9]{64}$ && $APPLICATION =~ ^[a-z][a-z0-9-]{0,22}[a-z0-9]$ ]]
jq -e --arg app "$APPLICATION" --arg platform "$PLATFORM" --arg id "$JOB" --arg sha "$REVISION" --arg attempt "${PWD##*/}" '
  .application==$app and .platform==$platform and .id==$id and .attempt==$attempt and
  .revision==$sha and (.files|length)==1 and (.version|test("^[0-9]+\\.[0-9]+\\.[0-9]+-rc\\.[1-9][0-9]*$")) and
  (.number|type)=="number" and (.number as $n | .version|endswith("-rc."+($n|tostring)))' manifest.json >/dev/null
apk=$(jq -er '"\(.application)-\(.platform)-\(.version)-\(.number).apk"' manifest.json)
[[ $apk =~ ^$APPLICATION-$PLATFORM-([0-9]{1,5})\.([0-9]{1,2})\.([0-9]{1,2})-rc\.([1-9][0-9]{0,3})-([1-9][0-9]{0,3})\.apk$ ]]
code=${BASH_REMATCH[5]}
if [[ $VERSION_CODE == semver ]]; then
  code=$(( ((10#${BASH_REMATCH[1]} * 100 + 10#${BASH_REMATCH[2]}) * 100 + 10#${BASH_REMATCH[3]}) * 10000 + code ))
fi
sum=$(jq -er --arg apk "$apk" '.files[$apk]' manifest.json)
[[ $sum =~ ^[0-9a-f]{64}$ && -f $apk && ! -L $apk ]]
cp "$apk" /tmp/input.apk
printf '%s  %s\n' "$sum" /tmp/input.apk | sha256sum -c -
aapt2 dump badging /tmp/input.apk > /tmp/badging
grep -F "package: name='$package' versionCode='$code' versionName='$(jq -r .version manifest.json)'" /tmp/badging
mkdir -p signed
tmp=$(mktemp -d signed/tmp.XXXXXXXX)
trap 'rm -rf "$tmp"; rm -f /private/{store,password}' EXIT
jq -cn --rawfile jwt /jwt/token --arg role "$ROLE" '{$jwt,$role}' |
  curl -fsS --max-time 20 -H 'Content-Type: application/json' --data-binary @- "$BAO/v1/auth/$AUTH/login" |
  jq -er '"X-Vault-Token: "+(.auth.client_token // error("login failed"))' |
  curl -fsS --max-time 20 -H @- "$BAO/v1/$KEY_PATH" |
  jq -er '.data.data | .keystore,.password' |
  { read -r store; read -r password; printf %s "$store" | base64 -d > /private/store; printf '%s\n' "$password" > /private/password; }
apksigner sign --ks /private/store --ks-pass file:/private/password --ks-key-alias "$APPLICATION" --out "$tmp/$apk" /tmp/input.apk
apksigner verify --print-certs "$tmp/$apk" > "$tmp/verification"
grep -Fx "Signer #1 certificate SHA-256 digest: $CERTIFICATE" "$tmp/verification"
ln "$tmp/$apk" "signed/$apk"
sha256sum "signed/$apk"
sha256sum "signed/$apk" | cut -d' ' -f1 | tr -d '\n' > "$(results.sha256.path)"
