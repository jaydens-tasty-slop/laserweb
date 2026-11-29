#!/usr/bin/env python3
"""Cross-build and operate the explicitly selected, disposable LASERWEB Pi."""

import argparse
import hashlib
import io
import ipaddress
import json
import os
from pathlib import Path
import shlex
import subprocess
import tarfile
import tempfile
from datetime import datetime, timezone

ROOT = Path(__file__).resolve().parents[1]
BUILD = ROOT / "bin" / "rpi-fixture"
REMOTE = "laserweb-pi/staging"
PACKAGES = ("sgio", "deviceidentity", "processsecurity")
DEFAULT_HOST = "pi@raspberrypi.local"


def run(argv, **kwargs):
    return subprocess.run(argv, check=True, cwd=ROOT, **kwargs)


def ssh(args, command, **kwargs):
    return run([
        "ssh", "-F", "/dev/null", "-i", str(Path(args.identity).resolve()),
        "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", f"UserKnownHostsFile={ROOT / 'ssh' / 'known_hosts'}",
        args.host, command,
    ], **kwargs)


def inspect(args):
    script = r'''
import glob, ipaddress, json, os, platform, subprocess
drives = {}
for path in glob.glob('/dev/disk/by-id/*'):
    target = os.path.realpath(path)
    if not target.startswith('/dev/sr'):
        continue
    name = os.path.basename(target)
    siblings = glob.glob('/sys/class/block/' + name + '/device/scsi_generic/sg*')
    if len(siblings) != 1:
        raise RuntimeError('optical drive must have exactly one SG sibling')
    sg = '/dev/' + os.path.basename(siblings[0])
    with open('/sys/class/block/' + name + '/queue/max_hw_sectors_kb') as limit:
        maximum = min(128 * 1024, int(limit.read().strip()) * 1024)
    maximum = maximum // 2048 * 2048
    drives.setdefault(target, {'by_id': path, 'sg': sg, 'max_data_in': maximum})
addresses = subprocess.check_output(['hostname', '-I'], text=True).split()
addresses = [a for a in addresses if ipaddress.ip_address(a).version == 4
             and ipaddress.ip_address(a).is_private]
print(json.dumps({'architecture': platform.machine(), 'addresses': addresses,
                  'drives': list(drives.values())}, indent=2))
'''
    result = ssh(args, "python3 -c " + shlex.quote(script), capture_output=True, text=True)
    return json.loads(result.stdout)


def build(args):
    BUILD.mkdir(parents=True, exist_ok=True)
    environment = dict(os.environ, GOOS="linux", GOARCH="arm", GOARM="6", CGO_ENABLED="0")
    run(["go", "build", "-mod=vendor", "-trimpath", "-o", str(BUILD / "laserwebd"),
         "./cmd/laserwebd"], env=environment)
    for package in PACKAGES:
        run(["go", "test", "-mod=vendor", "-c", "-o", str(BUILD / (package + ".test")),
             "./internal/" + package], env=environment)


def remember_ca(args, certificate):
    # Keep the host's trust identity outside disposable build output. Never
    # silently accept a different root after a reimage or partial CA deletion.
    pins = ROOT / "ssh" / "pi-ca-pins"
    pin = pins / (hashlib.sha256(args.host.encode()).hexdigest() + ".sha256")
    expected = pin.read_text().strip() if pin.is_file() else None
    if expected is None and args.host == DEFAULT_HOST and (BUILD / "ca.pem").is_file():
        saved = run(["openssl", "x509", "-outform", "DER", "-in", str(BUILD / "ca.pem")],
                    capture_output=True).stdout
        expected = hashlib.sha256(saved).hexdigest()
    if not certificate:
        if expected is not None:
            raise SystemExit("Pi CA is missing; restore the original CA. Refusing to create a replacement")
        return
    der = run(["openssl", "x509", "-outform", "DER"], input=certificate,
              capture_output=True).stdout
    fingerprint = hashlib.sha256(der).hexdigest()
    if expected is not None and expected != fingerprint:
        raise SystemExit("Pi CA fingerprint changed; restore the original CA. Refusing to trust a replacement")
    pins.mkdir(parents=True, exist_ok=True, mode=0o700)
    pin.write_text(fingerprint + "\n")
    return der


def remote_ca(args):
    return ssh(args, "sudo -n sh -c 'if test -f /etc/laserweb/pi-fixture/tls/ca.pem; "
               "then cat /etc/laserweb/pi-fixture/tls/ca.pem; fi'", capture_output=True).stdout


def deploy(args):
    remember_ca(args, remote_ca(args))
    facts = inspect(args)
    if facts["architecture"] != "armv6l":
        raise SystemExit("This fixture targets ARMv6; refuse deployment to a different architecture")
    selected = [d for d in facts["drives"] if not args.drive or d["by_id"] == args.drive]
    if len(selected) != 1:
        raise SystemExit("Select exactly one optical drive with --drive")
    address = args.address
    if address is None:
        if len(facts["addresses"]) != 1:
            raise SystemExit("Select the Pi's private IPv4 listener with --address")
        address = facts["addresses"][0]
    parsed = ipaddress.ip_address(address)
    if parsed.version != 4 or not parsed.is_private or parsed.is_loopback:
        raise SystemExit("--address must be a private LAN IPv4 address")
    build(args)
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w") as bundle:
        for name in ("laserwebd", *(p + ".test" for p in PACKAGES)):
            bundle.add(BUILD / name, arcname=name)
        for source, name in (
            ("tools/sgabi/check.c", "check.c"),
            ("deploy/systemd/laserwebd@.service", "laserwebd@.service"),
            ("deploy/rpi-harness/install-fixture.sh", "install-fixture.sh"),
            ("deploy/rpi-harness/ensure-ca.sh", "ensure-ca.sh"),
        ):
            bundle.add(ROOT / source, arcname=name)
    ssh(args, f"umask 077; mkdir -p {REMOTE}; tar -xf - -C {REMOTE}", input=archive.getvalue())
    drive = selected[0]
    if drive["max_data_in"] < 8192:
        raise SystemExit("Drive transfer limit cannot support the fixture's bounded probes")
    command = shlex.join([
        "bash", REMOTE + "/install-fixture.sh", drive["by_id"], drive["sg"],
        address, args.host.split("@")[-1],
        str(drive["max_data_in"]),
    ])
    ssh(args, command)
    certificate = remote_ca(args)
    der = remember_ca(args, certificate)
    if der is None:
        raise SystemExit("Deployment did not preserve a valid Pi CA")
    (BUILD / "ca.pem").write_bytes(certificate)
    (BUILD / "laserweb-pi-ca.cer").write_bytes(der)
    print(f"Ready: https://{address}:8443")
    print(f"Drive transfer cap: {drive['max_data_in']} bytes")
    print(f"Test CA: {BUILD / 'ca.pem'}")


def smoke(args):
    # Keep browser trust scoped to a temporary HOME, including both Chromium
    # NSS database locations. No insecure-certificate browser flags are used.
    ca = BUILD / "ca.pem"
    if not ca.is_file():
        raise SystemExit("Run deploy first to retrieve the fixture's public CA")
    address = args.address
    if address is None:
        addresses = inspect(args)["addresses"]
        if len(addresses) != 1:
            raise SystemExit("Select the Pi's private IPv4 listener with --address")
        address = addresses[0]
    origin = f"https://{address}:8443"
    timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    output = ROOT / "artifacts" / ("pi-" + args.mode + "-" + timestamp)
    with tempfile.TemporaryDirectory(prefix="laserweb-pi-browser-") as home:
        database = Path(home) / ".pki" / "nssdb"
        database.mkdir(parents=True)
        alternate = Path(home) / ".local" / "share" / "pki"
        alternate.parent.mkdir(parents=True)
        alternate.symlink_to(database.parent, target_is_directory=True)
        run(["certutil", "-N", "--empty-password", "-d", "sql:" + str(database)])
        run(["certutil", "-A", "-d", "sql:" + str(database), "-n", "LASERWEB Pi fixture",
             "-t", "C,,", "-i", str(ca)])
        environment = dict(os.environ, HOME=home, XDG_CONFIG_HOME=home + "/.config",
                           XDG_DATA_HOME=home + "/.local/share", SSL_CERT_FILE=str(ca))
        run(["python3", "tools/rpi_browser_harness.py", "--origin=" + origin,
             "--output-dir=" + str(output), "browser", "--browser-kind=chromium",
             "--mode=" + args.mode, "--trusted-home-auto"], env=environment)
    print(f"Evidence: {output / 'summary.json'}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--identity", default=str(ROOT / "ssh/id_agent"))
    parser.add_argument("--drive", help="exact optical /dev/disk/by-id name; auto-select only when unique")
    parser.add_argument("--address", help="private IPv4 listener; auto-select only when unique")
    parser.add_argument("--mode", choices=("sector-bridge", "clear-dvd-sample"), default="sector-bridge")
    parser.add_argument("command", choices=("inspect", "build", "deploy", "smoke", "status", "restart", "stop"))
    args = parser.parse_args()
    if args.command == "inspect":
        print(json.dumps(inspect(args), indent=2))
    elif args.command == "build":
        build(args)
    elif args.command == "deploy":
        deploy(args)
    elif args.command == "smoke":
        smoke(args)
    elif args.command == "status":
        ssh(args, "systemctl show laserwebd@pi-fixture.service --property=ActiveState,SubState,MainPID,MemoryCurrent,MemoryPeak,NRestarts")
        script = """
import subprocess
pid = int(subprocess.check_output(['systemctl', 'show', 'laserwebd@pi-fixture.service',
                                   '--property=MainPID', '--value'], text=True))
if pid:
    fields = {'Uid', 'Gid', 'Groups', 'NoNewPrivs', 'CapInh', 'CapPrm', 'CapEff',
              'CapAmb', 'VmRSS', 'VmHWM', 'VmSwap'}
    with open('/proc/' + str(pid) + '/status') as status:
        for line in status:
            if line.split(':', 1)[0] in fields:
                print(line.rstrip())
"""
        ssh(args, "python3 -c " + shlex.quote(script))
    else:
        ssh(args, f"sudo -n systemctl {args.command} laserwebd@pi-fixture.service")


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        raise SystemExit(error.returncode) from None
