#!/usr/bin/env bash
set -euo pipefail
umask 077
export HOME=/tmp
command -v apksigner >/dev/null
[[ $JOB =~ ^[0-9a-f]{32}$ && $REVISION =~ ^[0-9a-f]{40}$ ]]
set -- /artifacts/"$JOB"/*/manifest.json
[[ $# == 1 && -f $1 ]]
cd "$(dirname "$1")"
jq -e --arg id "$JOB" --arg sha "$REVISION" --arg attempt "${PWD##*/}" '
  .application=="beamspeak" and .platform=="android" and .id==$id and .attempt==$attempt and
  .revision==$sha and (.files|length)==1 and (.version|test("^[0-9]+\\.[0-9]+\\.[0-9]+-rc\\.[1-9][0-9]*$")) and
  (.number|type)=="number" and (.number as $n | .version|endswith("-rc."+($n|tostring)))' manifest.json >/dev/null
apk=$(jq -er '"beamspeak-android-\(.version)-\(.number).apk"' manifest.json)
[[ $apk =~ ^beamspeak-android-[0-9.]+-rc\.[1-9][0-9]{0,3}-[1-9][0-9]{0,3}\.apk$ ]]
sum=$(jq -er --arg apk "$apk" '.files[$apk]' manifest.json)
[[ $sum =~ ^[0-9a-f]{64}$ && -f $apk && ! -L $apk ]]
cp "$apk" /tmp/input.apk
printf '%s  %s\n' "$sum" /tmp/input.apk | sha256sum -c -
mkdir -p signed
tmp=$(mktemp -d signed/tmp.XXXXXXXX)
trap 'rm -rf "$tmp"; rm -f /private/{store,password}' EXIT
jq -cn --rawfile jwt /jwt/token --arg role "$ROLE" '{$jwt,$role}' |
  curl -fsS --max-time 20 -H 'Content-Type: application/json' --data-binary @- "$BAO/v1/auth/$AUTH/login" |
  jq -er '"X-Vault-Token: "+(.auth.client_token // error("login failed"))' |
  curl -fsS --max-time 20 -H @- "$BAO/v1/$KEY_PATH" |
  jq -er '.data.data | .keystore,.password' |
  { read -r store; read -r password; printf %s "$store" | base64 -d > /private/store; printf '%s\n' "$password" > /private/password; }
apksigner sign --ks /private/store --ks-pass file:/private/password --ks-key-alias beamspeak --out "$tmp/$apk" /tmp/input.apk
apksigner verify --print-certs "$tmp/$apk" > "$tmp/verification"
grep -Fx 'Signer #1 certificate SHA-256 digest: cad991433411ac6e185a95feb0f82340e909ef246e81cf81dee11b074196dd50' "$tmp/verification"
ln "$tmp/$apk" "signed/$apk"
sha256sum "signed/$apk"
sha256sum "signed/$apk" | cut -d' ' -f1 | tr -d '\n' > "$(results.sha256.path)"
