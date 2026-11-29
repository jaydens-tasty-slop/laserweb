# systemd deployment

`laserwebd@.service` runs one `laserwebd` instance for one optical drive as a
fixed unprivileged `laserwebd` account. In physical mode `laserwebd` refuses to
start if it runs as root, keeps saved-root IDs, has extra supplementary groups
or capabilities, or lacks `NoNewPrivileges`.

## Install

1. Build `./cmd/laserwebd` to `/usr/local/bin/laserwebd`. Make the binary and
   its parent directories root-owned and not group/other-writable.
2. Create one system user and primary group named `laserwebd`, with no
   supplementary groups or sudo/capability privileges.
3. Copy `laserwebd@.service` to `/etc/systemd/system/`. Copy
   `drive0.env.example` to `/etc/laserweb/drive0.env`, replace every
   placeholder, and make it root-owned mode `0600`. Give the `laserwebd`
   primary group read access to the configured TLS key.
4. Check the exact drive and note its resolved `/dev/sgN` (this opens and
   validates the device without sending it any command):

       LASERWEB_TEST_DRIVE_BY_ID=/dev/disk/by-id/ata-YOUR_DRIVE_ID \
         go test ./internal/deviceidentity -run '^TestHardwareIdentity$' -count=1 -v

5. Copy `10-device.conf.example` to
   `/etc/systemd/system/laserwebd@drive0.service.d/10-device.conf` and replace
   `sgN`. Give the `laserwebd` group read permission on that node, for example
   with a udev rule. The base unit allows no device until this drop-in exists.
6. Verify and start the service:

       systemd-analyze verify /etc/systemd/system/laserwebd@.service
       systemctl daemon-reload
       systemctl enable --now laserwebd@drive0.service

The listener accepts only loopback, private, or link-local addresses. Keep the
port inside your home network and use a host firewall.
