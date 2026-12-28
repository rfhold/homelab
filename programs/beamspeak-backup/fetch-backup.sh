#!/bin/sh
# fetch-backup.sh HOST FOLDER [DAYS]
#
# Fetches a backup over SSH, checks it, and deletes those older than DAYS, 30
# unless given. For a scheduled job on a machine of your own, which needs no
# open ports for this. Fails if anything is wrong, and then deletes nothing.
#
# The key for this should be able to do nothing else. On HOST, in
# ~root/.ssh/authorized_keys:
#   restrict,command="beamspeak-backup save" ssh-ed25519 ...
# SSH_CONFIG can name a configuration file for ssh.
set -eu
umask 077
host=$1 folder=$2 days=${3:-30}
case $days in
'' | 0* | *[!0-9]*) echo "not a number of days: $days" >&2; exit 1 ;;
esac
work=$(mktemp -d "$folder/.partial-XXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' INT TERM
ssh ${SSH_CONFIG:+-F "$SSH_CONFIG"} -T -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=15 \
    "$host" 'beamspeak-backup save' >"$work/backup.tar"
mkdir "$work/files"
tar -xf "$work/backup.tar" -C "$work/files"
(cd "$work/files" && sha256sum -c SHA256SUMS >&2)
name=beamspeak-$(date -u +%Y%m%dT%H%M%SZ).tar
sync "$work/backup.tar"
mv "$work/backup.tar" "$folder/$name"
find "$folder" -maxdepth 1 -type f -name 'beamspeak-*.tar' -mtime "+$days" -delete
echo "$folder/$name"
