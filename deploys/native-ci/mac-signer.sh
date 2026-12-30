#!/bin/bash
set -euo pipefail
[[ $EUID == 0 && $(uname) == Darwin && $(id -u ci-sign) == 492 && $1 == /* ]]
cd "$(dirname "$0")"
name=net.holdenitdown.apple-signer
root=/private/var/db/native-ci
[[ $(stat -f '%u:%Lp' "$root") == 0:700 ]]
umask 077
if [[ ! -f $root/signer.token ]]; then
    /usr/bin/openssl rand -hex 32 > "$root/signer.token"
fi
[[ $(stat -f '%u:%Lp' "$root/signer.token") == 0:600 ]]
tr -d '\n' < "$root/signer.token" | shasum -a 256
[[ ${2:-} == start ]] || exit 0
ca=/Users/ci-sign/Library/Keychains/apple-ca.keychain-db
for issuer in 'Apple Worldwide Developer Relations' 'Developer ID Certification Authority'; do
    if ! sudo -n -u ci-sign -H /usr/bin/security find-certificate -c "$issuer" "$ca" >/dev/null; then
        echo "Missing signer intermediate: $issuer in $ca" >&2
        exit 1
    fi
done
plutil -lint "$name.plist"
umask 022
if [[ ! -d /usr/local/libexec ]]; then
    install -d -m 0755 -o root -g wheel /usr/local/libexec
fi
install -d -m 0755 -o root -g wheel /usr/local/libexec/native-ci
for file in apple-sign.py sign-daemon.py; do
    install -o root -g wheel -m 0644 "$1/$file" "/usr/local/libexec/native-ci/$file"
done
if launchctl print "system/$name" >/dev/null 2>&1; then
    launchctl bootout "system/$name"
    for attempt in {1..20}; do
        if ! launchctl print "system/$name" >/dev/null 2>&1; then break; fi
        sleep 0.25
    done
fi
install -o root -g wheel -m 0644 "$name.plist" "/Library/LaunchDaemons/$name.plist"
launchctl bootstrap system "/Library/LaunchDaemons/$name.plist"
