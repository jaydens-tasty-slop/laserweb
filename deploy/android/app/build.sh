#!/bin/sh
# Build the no-root LASERWEB APK without Gradle: laserwebd (pure Go, arm64)
# rides in lib/arm64-v8a/liblaserwebd.so, and one Java activity hands it the
# USB drive and opens the player in a Chrome Custom Tab. Needs an Android SDK
# platform and build-tools, a JDK, Go, and zip. Output: bin/android/laserweb.apk
# (bin/ is gitignored).
#
# Signing: KEYSTORE (PKCS12), KEYSTORE_PASS and KEY_ALIAS select the key. If
# KEYSTORE does not exist, a new key is generated there, so a build without a
# release key still produces an installable APK.
set -eu

SDK=${ANDROID_HOME:-$HOME/Android/Sdk}
API=${PLATFORM_API:-36}
BUILD_TOOLS=${BUILD_TOOLS:-$(ls "$SDK/build-tools" | sort -V | tail -1)}
BT=$SDK/build-tools/$BUILD_TOOLS
PLATFORM=$SDK/platforms/android-$API/android.jar
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
OUT=${OUT:-$REPO/bin/android}
WORK=$OUT/work
KEYSTORE=${KEYSTORE:-$HOME/.android/laserweb-debug.keystore}
KEYSTORE_PASS=${KEYSTORE_PASS:-android}
KEY_ALIAS=${KEY_ALIAS:-laserweb}
export KEYSTORE_PASS

for need in "$BT/aapt2" "$BT/d8" "$BT/zipalign" "$BT/apksigner" "$PLATFORM"; do
	[ -e "$need" ] || { echo "missing $need" >&2; exit 1; }
done

rm -rf "$WORK"
mkdir -p "$WORK/classes" "$WORK/apk/lib/arm64-v8a"

(cd "$REPO" && GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -mod=vendor -trimpath \
	-ldflags=-s -o "$WORK/apk/lib/arm64-v8a/liblaserwebd.so" ./cmd/laserwebd)

"$BT/aapt2" compile --dir "$HERE/res" -o "$WORK/res.zip"
"$BT/aapt2" link -I "$PLATFORM" --manifest "$HERE/AndroidManifest.xml" \
	--min-sdk-version 30 --target-sdk-version "$API" -o "$WORK/unsigned.apk" "$WORK/res.zip"

# shellcheck disable=SC2046
javac -source 8 -target 8 -Xlint:-options -bootclasspath "$PLATFORM:$BT/core-lambda-stubs.jar" -d "$WORK/classes" \
	$(find "$HERE/src" -name '*.java')
# shellcheck disable=SC2046
"$BT/d8" --release --min-api 30 --lib "$PLATFORM" --output "$WORK/apk" \
	$(find "$WORK/classes" -name '*.class')

# Fixed timestamps and entry order keep the APK byte-for-byte reproducible for
# the same sources, toolchains and signing key.
find "$WORK/apk" -exec touch -h -d 1981-01-01T00:00:00Z {} +
(cd "$WORK/apk" && TZ=UTC zip -X -q -D "$WORK/unsigned.apk" classes.dex lib/arm64-v8a/liblaserwebd.so)
"$BT/zipalign" -f -P 16 4 "$WORK/unsigned.apk" "$WORK/aligned.apk"

if [ ! -f "$KEYSTORE" ]; then
	mkdir -p "$(dirname "$KEYSTORE")"
	keytool -genkeypair -storetype PKCS12 -keystore "$KEYSTORE" -storepass:env KEYSTORE_PASS \
		-alias "$KEY_ALIAS" -keyalg RSA -keysize 3072 -validity 10000 -dname "CN=LASERWEB debug" >/dev/null
fi
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-key-alias "$KEY_ALIAS" \
	--ks-pass env:KEYSTORE_PASS --key-pass env:KEYSTORE_PASS \
	--out "$OUT/laserweb.apk" "$WORK/aligned.apk"
"$BT/apksigner" verify "$OUT/laserweb.apk"
unzip -p "$OUT/laserweb.apk" lib/arm64-v8a/liblaserwebd.so | sha256sum | sed 's/-$/lib\/arm64-v8a\/liblaserwebd.so/'
sha256sum "$OUT/laserweb.apk"
