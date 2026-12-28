#!/usr/bin/env bash
# build.sh OUTPUT_DIR
set -euo pipefail

target_serial=S73VNJ0W330017M
iso=debian-13.8.0-amd64-netinst.iso
iso_sha256=3770c7a54890f7574a68a8b402e553806a81d6bccfb379554caad3a9a857931e
iso_url=https://cdimage.debian.org/debian-cd/13.8.0/amd64/iso-cd/$iso
keys_url=https://github.com/rfhold.keys

here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "${1:?usage: build.sh OUTPUT_DIR}"
out=$(cd "$1" && pwd)

[ -f "$out/$iso" ] || curl -fL --retry 3 -o "$out/$iso.part" "$iso_url"
[ -f "$out/$iso" ] || mv "$out/$iso.part" "$out/$iso"
echo "$iso_sha256  $out/$iso" | shasum -a 256 -c -

curl -fsS "$keys_url" >"$out/authorized_keys"
grep -q '^ssh-' "$out/authorized_keys"
echo "Trusted keys:"
ssh-keygen -lf "$out/authorized_keys"
printf '%s\n' "$target_serial" >"$out/target-serial"

docker run --rm -i -v "$here:/src:ro" -v "$out:/out" -e "ISO=$iso" debian:trixie bash -s <<'EOF'
set -euo pipefail
apt-get update -qq
apt-get install -y -qq xorriso cpio >/dev/null 2>&1
mkdir /add
cp /src/preseed.cfg /src/select-disk.sh /src/select-disk.templates /src/finish.sh /out/authorized_keys /out/target-serial /add/
xorriso -osirrox on -indev "/out/$ISO" -extract /install.amd/initrd.gz /initrd.gz 2>/dev/null
chmod u+w /initrd.gz
(cd /add && find . -type f | cpio -o -H newc --owner 0:0 --quiet | gzip -9) >>/initrd.gz
rm -f /out/jupiter-installer.iso
xorriso -indev "/out/$ISO" -outdev /out/jupiter-installer.iso \
    -map /initrd.gz /install.amd/initrd.gz \
    -map /src/grub.cfg /boot/grub/grub.cfg \
    -boot_image any replay 2>&1 | tail -3
EOF
shasum -a 256 "$out/jupiter-installer.iso"
