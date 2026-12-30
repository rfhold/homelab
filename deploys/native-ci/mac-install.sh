#!/bin/bash
set -euo pipefail
[[ $EUID == 0 && $(uname) == Darwin && $(id -u ci) == 491 ]]
cd "$(dirname "$0")"
name=net.holdenitdown.build-worker
if launchctl print "system/$name" >/dev/null 2>&1; then
    launchctl bootout "system/$name"
fi
install -d /usr/local/bin
install -m 0755 "$1" /usr/local/bin/build-worker
install -m 0644 "$name.plist" "/Library/LaunchDaemons/$name.plist"
install -d -m 0700 /private/var/db/native-ci
cd /private/var/db/native-ci
umask 077
if [[ ! -f worker.token ]]; then /usr/bin/openssl rand -hex 32 > worker.token; fi
tr -d "\n" <worker.token | shasum -a 256
sudo -u ci -H /bin/rm -f /Users/ci/worker.token
if [[ ${2:-} == start ]]; then
    launchctl bootstrap system "/Library/LaunchDaemons/$name.plist"
fi
