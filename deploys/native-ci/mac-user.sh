#!/bin/bash
set -euo pipefail
[[ $EUID == 0 && $(uname) == Darwin ]]
case ${1:-ci} in
  ci) user=ci uid=491 ;;
  ci-sign) user=ci-sign uid=492 ;;
  *) exit 1 ;;
esac
home=/Users/$user
if id "$user" >/dev/null 2>&1; then
  [[ $(id -u "$user") == "$uid" && $(id -g "$user") == "$uid" && $(dscl . -read "/Users/$user" NFSHomeDirectory) == "NFSHomeDirectory: $home" ]]
else
  [[ ! -e $home && ! -L $home ]]
  dscl . -list /Users UniqueID | awk -v n="$uid" '$2==n {exit 1}'
  if ! dscl . -read "/Groups/$user" >/dev/null 2>&1; then
    dscl . -list /Groups PrimaryGroupID | awk -v n="$uid" '$2==n {exit 1}'
    dscl . -create "/Groups/$user"
    dscl . -create "/Groups/$user" PrimaryGroupID "$uid"
  fi
  [[ $(dscl . -read "/Groups/$user" PrimaryGroupID) == "PrimaryGroupID: $uid" ]]
  dscl . -create "/Users/$user"
  dscl . -create "/Users/$user" UniqueID "$uid"
  dscl . -create "/Users/$user" PrimaryGroupID "$uid"
  dscl . -create "/Users/$user" NFSHomeDirectory "$home"
  dscl . -create "/Users/$user" UserShell /usr/bin/false
  dscl . -create "/Users/$user" IsHidden 1
  dscl . -create "/Users/$user" Password '*'
fi
[[ ! -L $home ]]
install -d -m 0700 -o "$user" -g "$user" "$home"
id "$user"
