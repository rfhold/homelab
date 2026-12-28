#!/bin/sh
set -e

mkdir -p /target/home/rfhold/.ssh
cp /authorized_keys /target/home/rfhold/.ssh/authorized_keys
chmod 700 /target/home/rfhold/.ssh
chmod 600 /target/home/rfhold/.ssh/authorized_keys
in-target chown -R rfhold:rfhold /home/rfhold/.ssh

echo 'rfhold ALL=(ALL) NOPASSWD: ALL' >/target/etc/sudoers.d/rfhold
chmod 440 /target/etc/sudoers.d/rfhold
in-target visudo -cf /etc/sudoers.d/rfhold

cat >/target/etc/ssh/sshd_config.d/10-keys-only.conf <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
EOF
in-target systemctl enable ssh
