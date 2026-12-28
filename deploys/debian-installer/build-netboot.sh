#!/usr/bin/env bash
# build-netboot.sh OUTPUT_DIR
# Needs authorized_keys and target-serial from build.sh in OUTPUT_DIR.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
out=$(cd "${1:?usage: build-netboot.sh OUTPUT_DIR}" && pwd)
grep -q '^ssh-' "$out/authorized_keys"
[ -s "$out/target-serial" ]
rm -rf "$out/netboot"
mkdir "$out/netboot"

docker run --rm -i --platform linux/amd64 -v "$here:/src:ro" -v "$out:/out" debian:trixie bash -s <<'EOF'
set -euo pipefail
apt-get update -qq
apt-get install -y -qq curl ca-certificates gpgv debian-archive-keyring cpio grub-efi-amd64-bin grub-common >/dev/null 2>&1
dist=https://deb.debian.org/debian/dists/trixie
images=main/installer-amd64/current/images
mkdir /w /add && cd /w
curl -fsSO "$dist/InRelease"
gpgv --keyring /usr/share/keyrings/debian-archive-keyring.gpg --output Release InRelease 2>&1 | grep 'Good signature'
curl -fsSO "$dist/$images/SHA256SUMS"
sum=$(awk -v f="$images/SHA256SUMS" '/^SHA256:/{s=1;next} /^[^ ]/{s=0} s&&$3==f{print $1}' Release)
[ -n "$sum" ]
echo "$sum  SHA256SUMS" | sha256sum -c -
for f in linux initrd.gz; do
    curl -fsSO "$dist/$images/netboot/debian-installer/amd64/$f"
    want=$(awk -v f="./netboot/debian-installer/amd64/$f" '$2==f{print $1}' SHA256SUMS)
    [ -n "$want" ]
    echo "$want  $f" | sha256sum -c -
done
cp /src/preseed.cfg /src/select-disk.sh /src/select-disk.templates /src/finish.sh /out/authorized_keys /out/target-serial /add/
(cd /add && find . -type f | cpio -o -H newc --owner 0:0 --quiet | gzip -9) >>initrd.gz
cat >grub.cfg <<'CFG'
search --no-floppy --file --set=root /jupiter-installer/linux
echo "Starting the Debian installer for Jupiter"
linux /jupiter-installer/linux auto=true priority=critical modprobe.blacklist=ahci,mpt3sas ---
initrd /jupiter-installer/initrd.gz
boot
CFG
grub-mkstandalone -O x86_64-efi -o installer.efi --modules="part_gpt fat search search_fs_file linux normal echo" "boot/grub/grub.cfg=grub.cfg"
cp linux initrd.gz installer.efi /out/netboot/
EOF
(cd "$out/netboot" && shasum -a 256 linux initrd.gz installer.efi | tee SHA256SUMS; ls -l)
