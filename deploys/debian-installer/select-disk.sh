#!/bin/sh
serial=$(cat /target-serial)

stop() {
    logger -t select-disk "stopped: $1"
    . /usr/share/debconf/confmodule
    db_x_loadtemplatefile /select-disk.templates || true
    while :; do
        db_subst jupiter/stopped REASON "$1" || true
        db_fset jupiter/stopped seen false || true
        db_input critical jupiter/stopped || true
        db_go || true
        sleep 2
    done
}

[ -n "$serial" ] || stop "no target serial in this image"

disk=
count=0
for path in /sys/block/nvme*; do
    [ -r "$path/device/serial" ] || continue
    if [ "$(tr -d ' \n' <"$path/device/serial")" = "$serial" ]; then
        disk=/dev/${path##*/}
        count=$((count + 1))
    fi
done

[ "$count" = 1 ] || stop "found $count disks with serial $serial"
[ -b "$disk" ] || stop "$disk is not a block device"

if ! grep -qw jupiter.reinstall=1 /proc/cmdline; then
    for part in "$disk"p*; do
        [ -b "$part" ] || continue
        label=$(dd if="$part" bs=1 skip=1144 count=16 2>/dev/null | tr -d '\000')
        [ "$label" != jupiter-root ] || stop "Debian is already installed on $disk; remove the USB stick"
    done
fi

# partman cannot delete LVM thin volumes, so clear the LVM labels first.
for part in "$disk"p*; do
    [ -b "$part" ] || continue
    vg=$(pvs --noheadings -o vg_name "$part" 2>/dev/null | tr -d ' ')
    [ -z "$vg" ] || vgchange -an "$vg" || stop "could not deactivate volume group $vg on $disk"
done
for part in "$disk"p*; do
    [ -b "$part" ] || continue
    pvs "$part" >/dev/null 2>&1 || continue
    dd if=/dev/zero of="$part" bs=1M count=1 || logger -t select-disk "could not clear $part"
done
sync

debconf-set partman-auto/disk "$disk" || stop "could not select $disk"
debconf-set grub-installer/bootdev "$disk" || stop "could not select $disk"
logger -t select-disk "selected $disk with serial $serial"
