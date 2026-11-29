#!/bin/bash
# Run only on the explicitly authorized disposable Pi, from the staging bundle.
set -euo pipefail
cd "$(dirname "$0")"
drive=$1
sg=$2
address=$3
hostname=$4
max_data_in=$5
unset LASERWEB_TEST_DRIVE_BY_ID LASERWEB_TEST_SG_DEVICE LASERWEB_TEST_READ_SIZES

# Verify native pointer layout and ordinary tests before issuing any SCSI command.
cc -std=c11 -Wall -Wextra -Werror -o sgabi-check check.c
./sgabi-check
./sgio.test -test.v
./deviceidentity.test -test.v
./processsecurity.test -test.v
# On a redeploy the node already belongs to laserwebd. Use its current primary
# gid for these unprivileged probes, without granting supplementary groups.
node_gid=$(stat -c %g "$sg")
sudo -n setpriv --reuid="$(id -u)" --regid="$node_gid" --clear-groups --no-new-privs \
  env LASERWEB_TEST_DRIVE_BY_ID="$drive" ./deviceidentity.test -test.run='^TestHardwareIdentity$' -test.v
sudo -n setpriv --reuid="$(id -u)" --regid="$node_gid" --clear-groups --no-new-privs \
  env LASERWEB_TEST_SG_DEVICE="$sg" ./sgio.test -test.run='^TestHardwareInquiry$' -test.v

sudo -n bash -s -- "$PWD" "$drive" "$sg" "$address" "$hostname" "$max_data_in" <<'INSTALL'
set -euo pipefail
staging=$1
drive=$2
sg=$3
address=$4
hostname=$5
max_data_in=$6
getent passwd laserwebd >/dev/null || useradd --system --user-group --no-create-home --shell /usr/sbin/nologin laserwebd
install -d -o root -g laserwebd -m 0750 /etc/laserweb/pi-fixture/tls
tls=/etc/laserweb/pi-fixture/tls
fixture_state=new
if [ -e /etc/laserweb/pi-fixture.env ] || [ -e "$tls/server.pem" ] || \
   [ -e /etc/systemd/system/laserwebd@pi-fixture.service.d/10-fixture.conf ]; then
    fixture_state=existing
fi
bash "$staging/ensure-ca.sh" "$tls" /etc/laserweb/pi-fixture/ca.sha256 "$fixture_state"
umask 077
openssl req -new -newkey rsa:2048 -nodes -subj "/CN=$hostname" -keyout "$tls/server.key" -out "$tls/server.csr"
cat > "$tls/server.ext" <<EOF
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:$hostname,IP:$address
EOF
openssl x509 -req -in "$tls/server.csr" -CA "$tls/ca.pem" -CAkey "$tls/ca.key" -CAcreateserial \
  -days 30 -extfile "$tls/server.ext" -out "$tls/server.pem"
chown root:laserwebd "$tls/server.key" "$tls/server.pem"
chmod 0640 "$tls/server.key" "$tls/server.pem"
chmod 0644 "$tls/ca.pem"

systemctl stop laserwebd@pi-fixture.service || true
install -o root -g root -m 0755 "$staging/laserwebd" /usr/local/bin/laserwebd
install -o root -g root -m 0644 "$staging/laserwebd@.service" /etc/systemd/system/laserwebd@.service
install -d -m 0755 /etc/systemd/system/laserwebd@pi-fixture.service.d
cat > /etc/laserweb/pi-fixture.env <<EOF
LASERWEB_LISTEN=$address:8443
LASERWEB_ORIGIN=https://$address:8443
LASERWEB_TLS_CERT=$tls/server.pem
LASERWEB_TLS_KEY=$tls/server.key
LASERWEB_MAX_DATA_IN=$max_data_in
LASERWEB_DRIVE_BY_ID=$drive
LASERWEB_DRIVE_VENDOR=
LASERWEB_DRIVE_MODEL=
LASERWEB_DRIVE_REVISION=
LASERWEB_DRIVE_SYSFS=
EOF
chmod 0600 /etc/laserweb/pi-fixture.env
cat > /etc/systemd/system/laserwebd@pi-fixture.service.d/10-fixture.conf <<EOF
[Service]
DeviceAllow=$sg r
ExecStart=
ExecStart=/usr/local/bin/laserwebd -listen=\${LASERWEB_LISTEN} -origin=\${LASERWEB_ORIGIN} -tls-cert=\${LASERWEB_TLS_CERT} -tls-key=\${LASERWEB_TLS_KEY} -max-data-in=\${LASERWEB_MAX_DATA_IN} -drive-by-id=\${LASERWEB_DRIVE_BY_ID} -trusted-home-auto-pair
[Install]
WantedBy=multi-user.target
EOF
sgname=${sg#/dev/}
devpath=$(readlink -f "/sys/class/scsi_generic/$sgname")
devpath=${devpath#/sys}
cat > /etc/udev/rules.d/70-laserweb-pi-fixture.rules <<EOF
SUBSYSTEM=="scsi_generic", KERNEL=="$sgname", DEVPATH=="$devpath", GROUP="laserwebd", MODE="0640"
EOF
udevadm control --reload-rules
chown root:laserwebd "$sg"
chmod 0640 "$sg"
systemd-analyze verify /etc/systemd/system/laserwebd@.service
systemctl daemon-reload
systemctl enable --now laserwebd@pi-fixture.service
curl --retry 10 --retry-connrefused --retry-delay 1 --fail --silent --show-error --cacert "$tls/ca.pem" "https://$address:8443/healthz"
systemctl show laserwebd@pi-fixture.service --property=ActiveState,SubState,MainPID,MemoryCurrent,NRestarts
INSTALL
