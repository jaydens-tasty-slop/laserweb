#!/bin/bash
# Preserve the fixture's installed trust root; only a fresh fixture may create one.
set -euo pipefail
tls=$1
pin=$2
existing=$3
fail() { printf 'Pi CA: %s\n' "$1" >&2; exit 1; }
umask 077
exec 9>"$tls/.ca.lock"
flock -x 9
work=$(mktemp -d "$tls/.ca-check.XXXXXX")
trap 'rm -rf -- "$work"' EXIT

if [ ! -f "$tls/ca.pem" ] || [ ! -f "$tls/ca.key" ]; then
    if [ -e "$tls/ca.pem" ] || [ -e "$tls/ca.key" ] || [ -e "$pin" ] || [ "$existing" != new ]; then
        fail 'saved CA certificate/key is missing; restore the original CA. Refusing to generate a replacement.'
    fi
    openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj '/CN=LASERWEB disposable Pi test CA' \
      -keyout "$work/ca.key" -out "$work/ca.pem" -addext 'basicConstraints=critical,CA:TRUE' \
      -addext 'keyUsage=critical,keyCertSign,cRLSign'
    mv "$work/ca.key" "$tls/ca.key"
    mv "$work/ca.pem" "$tls/ca.pem"
fi

# Expiry, malformed state, or a mismatched key must require repair, never rotation.
openssl verify -check_ss_sig -CAfile "$tls/ca.pem" "$tls/ca.pem" >/dev/null || \
    fail 'saved CA certificate is invalid or expired; refusing to replace it.'
openssl x509 -in "$tls/ca.pem" -noout -ext basicConstraints | \
    grep -q 'CA:TRUE' || fail 'saved certificate is not a CA.'
openssl x509 -in "$tls/ca.pem" -pubkey -noout | \
    openssl pkey -pubin -outform DER > "$work/cert-public.der"
openssl pkey -in "$tls/ca.key" -pubout -outform DER > "$work/key-public.der"
cmp -s "$work/cert-public.der" "$work/key-public.der" || \
    fail 'saved CA key does not match its certificate; refusing to replace either.'
fingerprint=$(openssl x509 -in "$tls/ca.pem" -outform DER | sha256sum)
fingerprint=${fingerprint%% *}
if [ -e "$pin" ]; then
    [ "$(cat "$pin")" = "$fingerprint" ] || \
        fail 'saved CA fingerprint changed; restore the original CA. Refusing replacement.'
else
    printf '%s\n' "$fingerprint" > "$work/ca.sha256"
    mv "$work/ca.sha256" "$pin"
fi
chmod 0600 "$tls/ca.key" "$pin"
chmod 0644 "$tls/ca.pem"
printf 'Preserved Pi CA SHA-256: %s\n' "$fingerprint"
