set -euo pipefail
image=$1
root=/opt/beamspeak
roles=(accounts private public thinktank bool)
legacy=(beamspeak-accounts beamspeak-server@{private,public,thinktank,bool})
units=("${roles[@]/#/beamspeak-container@}")
exec 9>/run/beamspeak-install.lock
flock -n 9
install -d -m755 "$root"
previous=$(readlink "$root/current" || true)
if [[ -z $previous ]]; then
  for unit in "${legacy[@]}"; do systemctl is-active --quiet "$unit"; done
  test "$(grep -Fc /usr/share/beamspeak/web /etc/caddy/Caddyfile)" = 4
else
  test -s "$previous/image"
  test "$(grep -Fc "$root/current/web" /etc/caddy/Caddyfile)" = 4
fi
release=$(mktemp -d "$root/release.XXXXXXXX")
chmod 755 "$release"
echo "$image" >"$release/image"
cid=$(docker create --network none "$image")
trap 'docker rm "$cid" >/dev/null' EXIT
docker cp "$cid:/usr/share/beamspeak/web" "$release/web"
test -s "$release/web/index.html"
docker rm "$cid" >/dev/null
trap - EXIT
cat >"$release/start" <<'START'
set -euo pipefail
role=$1
case "$role" in
  accounts) dir=/var/lib/beamspeak-accounts; binary=beamspeak-accounts; key=BEAMSPEAK_ACCOUNTS_ARGS ;;
  private|public|thinktank|bool) dir=/var/lib/beamspeak/$role; binary=beamspeak-server; key=BEAMSPEAK_ARGS ;;
  *) exit 1 ;;
esac
IFS= read -r line <"/etc/beamspeak/$role.env"
[[ $line == "$key="* ]]
read -ra args <<<"${line#*=}"
creds=/run/beamspeak-container-$role
install -m400 -o 65534 -g 65534 /etc/beamspeak/store.key "$creds/store.key"
options=()
if [[ $role == accounts ]]; then
  install -m400 -o 65534 -g 65534 /etc/beamspeak/issuer.key "$creds/issuer.key"
  options+=(-v "$creds/issuer.key:/issuer.key:ro")
  args=(--data "$dir" --issuer-key /issuer.key serve "${args[@]}")
else
  options+=(--memory 500m)
fi
exec docker run --rm --name "beamspeak-$role" --network host --cgroup-parent=beamspeak.slice \
  --pull never --user 65534:65534 --read-only --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /tmp:rw,nosuid,nodev,noexec,size=64m --ulimit nofile=65536:65536 \
  --mount "type=bind,src=$(realpath "$dir"),dst=$dir" \
  -v "$creds/store.key:/store.key:ro" -e BEAMSPEAK_STORE_KEY=/store.key \
  "${options[@]}" --entrypoint "/usr/bin/$binary" "$(cat /opt/beamspeak/current/image)" "${args[@]}"
START
cat >/etc/systemd/system/beamspeak.slice <<'SLICE'
[Slice]
IPAddressDeny=169.254.0.0/16
SLICE
cat >/etc/systemd/system/beamspeak-container@.service <<'UNIT'
[Unit]
Requires=docker.service beamspeak.slice
After=docker.service network-online.target beamspeak.slice
PartOf=docker.service
StartLimitIntervalSec=0
[Service]
RuntimeDirectory=beamspeak-container-%i
RuntimeDirectoryMode=0700
ExecStart=/bin/bash /opt/beamspeak/current/start %i
ExecStop=/usr/bin/docker stop -t 30 beamspeak-%i
TimeoutStopSec=45
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl start beamspeak.slice
umask 077
backup=$(mktemp -d /root/beamspeak-rollback.XXXXXXXX)
cp -p /etc/caddy/Caddyfile "$backup/Caddyfile"
sed 's|/usr/share/beamspeak/web|/opt/beamspeak/current/web|g' "$backup/Caddyfile" >"$backup/next"
caddy validate --adapter caddyfile --config "$backup/next" >/dev/null 2>&1
beamspeak-backup save >"$backup/backup.tar"
tar -xf "$backup/backup.tar" -C "$backup"
(cd "$backup" && sha256sum --check SHA256SUMS)
check_size() {
  local size
  size=$(du -scB1 /var/lib/private/beamspeak /var/lib/private/beamspeak-accounts | tail -1 | cut -f1)
  (( size > 0 && size < 256*1024*1024 ))
  (( $(df -B1 --output=avail "$backup" | tail -1) > size + 1024*1024*1024 ))
}
check_size
routes() {
  local site host
  for site in id private public thinktank bool; do
    host=$site.beamspeak.io
    curl -fsS --max-time 8 --resolve "$host:443:127.0.0.1" "https://$host/" -o /dev/null || return 1
  done
}
routes
switch() {
  ln -s "$1" "$backup/link"
  mv -Tf "$backup/link" "$root/current"
}
rollback() {
  trap - EXIT
  echo "Restoring previous BeamSpeak services" >&2
  systemctl disable --now "${units[@]}"
  for role in "${roles[@]}"; do
    test -z "$(docker ps -q --filter "name=^/beamspeak-$role$")"
  done
  cp -p "$backup/Caddyfile" /etc/caddy/Caddyfile
  if [[ -n $previous ]]; then
    switch "$previous"
    systemctl enable --now "${units[@]}"
    restored=("${units[@]}")
  else
    rm -f "$root/current"
    systemctl enable --now "${legacy[@]}"
    restored=("${legacy[@]}")
  fi
  systemctl reload caddy
  for attempt in {1..30}; do routes 2>/dev/null && break; sleep 1; done
  routes
  for unit in "${restored[@]}"; do systemctl is-active --quiet "$unit"; done
  echo "Previous BeamSpeak services restored" >&2
  exit 1
}
trap rollback EXIT
if [[ -z $previous ]]; then
  systemctl disable --now "${legacy[@]}"
else
  systemctl stop "${units[@]}"
fi
check_size
cp -a /var/lib/private/beamspeak /var/lib/private/beamspeak-accounts "$backup/"
switch "$release"
systemctl enable --now "${units[@]}"
ready() {
  local port role
  for port in 8070 8080 8090 8100 8110; do
    (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null || return 1
  done
  for role in "${roles[@]}"; do
    test "$(docker inspect -f '{{.State.Running}} {{.Config.Image}}' "beamspeak-$role")" = "true $image" || return 1
  done
}
for attempt in {1..30}; do ready && break; sleep 1; done
ready
cat "$backup/next" >/etc/caddy/Caddyfile
systemctl reload caddy
sleep 3
ready
routes
trap - EXIT
echo "Five containers and HTTPS routes ready; rollback directory $backup"
