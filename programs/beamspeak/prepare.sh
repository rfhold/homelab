set -euo pipefail
image=$1
test "$(dpkg --print-architecture)" = amd64
systemctl is-active --quiet caddy
test -s /etc/beamspeak/issuer.key
test -s /etc/beamspeak/store.key
test -s /etc/beamspeak/backup.key
test "$(wc -l </etc/beamspeak/stores)" -eq 5
for dir in /var/lib/beamspeak-accounts /var/lib/beamspeak/{private,public,bool,thinktank}; do
  test "$(realpath "$dir")" = "/var/lib/private/${dir#/var/lib/}"
  test "$(stat -Lc %u:%g:%a "$dir")" = 65534:65534:700
done
while read -r name db; do
  test -s "$db"
  test "$(stat -c %u:%g "$db")" = 65534:65534
  test "$(head -c16 "$db" | base64)" != U1FMaXRlIGZvcm1hdCAzAA==
done </etc/beamspeak/stores

if ! command -v docker >/dev/null; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get -s --no-install-recommends install docker.io docker-cli | grep '^0 upgraded, .* 0 to remove'
  install -d /etc/docker
  config='{"bridge":"none","iptables":false,"ip6tables":false,"ip-forward":false}'
  if test -e /etc/docker/daemon.json; then
    test "$(cat /etc/docker/daemon.json)" = "$config"
  else
    echo "$config" >/etc/docker/daemon.json
  fi
  apt-get install --no-remove --no-install-recommends -y docker.io docker-cli
  systemctl enable --now docker
fi
test "$(docker info --format '{{.CgroupDriver}}')" = systemd
docker pull "$image"
test "$(docker image inspect --format '{{.Architecture}} {{.Config.User}}' "$image")" = "amd64 10001:10001"
umask 077
work=$(mktemp -d /root/beamspeak-check.XXXXXXXX)
trap 'rm -rf "$work"' EXIT
beamspeak-backup save >"$work/backup.tar"
docker run --rm -i --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --user 0:0 --tmpfs /tmp:rw,nosuid,nodev,noexec,size=256m \
  -v /etc/beamspeak/store.key:/etc/beamspeak/store.key:ro \
  -v /etc/beamspeak/backup.key:/etc/beamspeak/backup.key:ro \
  --entrypoint /bin/sh "$image" -ec '
    export BEAMSPEAK_STORE_KEY=/etc/beamspeak/store.key BEAMSPEAK_BACKUP_KEY=/etc/beamspeak/backup.key
    export BEAMSPEAK_STORES=/tmp/stores
    for role in accounts private public thinktank bool; do
      echo "$role /tmp/$role.sqlite"
    done >"$BEAMSPEAK_STORES"
    beamspeak-backup restore
    while read -r role db; do beamspeak-store "$db"; done <"$BEAMSPEAK_STORES"
  ' <"$work/backup.tar"
echo "Verified all five encrypted stores"
