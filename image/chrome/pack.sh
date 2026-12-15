#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The Chrome extension "A13 phone identity" (a13-browsing/): one identity
# everywhere, Chrome on an Android phone. Its static ruleset (hints.json)
# sends client hints that match the wrapper's Android user agent
# (google-chrome-a13): Sec-CH-UA-Mobile ?1, Sec-CH-UA-Platform "Android";
# uadata.js says the same in navigator.userAgentData, and intent.js sends
# an intent:// link (an Android app) to its web fallback. Chrome installs
# it by policy (etc/opt/chrome/policies/managed/a13-browsing.json:
# ExtensionInstallForcelist, a file:// update URL), since branded Chrome
# ignores --load-extension.
#
#   image/chrome/pack.sh     # -> image/overlay/usr/share/a13/chrome-ext/
#
# The packed .crx and updates.xml are in the overlay, so an image build
# needs neither this script nor the key. After a change in a13-browsing/,
# raise "version" in its manifest.json and run this on the PC (it needs
# Google Chrome there): Chrome on the phone takes the new version at its
# next start.
#
# KEY: the private key that gives the extension its ID,
# epackidpahlhiohoalolggehohlphfbc, which the policy names (default
# out/keys/a13-browsing.pem). It is never in the repository; without it a
# new key gives a new ID, and the policy must name that one instead.
set -euo pipefail
ROOT=$(realpath "$(dirname "$0")/../..")
S=$ROOT/image/chrome
KEY=${KEY:-$ROOT/out/keys/a13-browsing.pem}
OUTD=$ROOT/image/overlay/usr/share/a13/chrome-ext
ID=epackidpahlhiohoalolggehohlphfbc
CRX_ON_PHONE=/usr/share/a13/chrome-ext/a13-browsing.crx
[ -f "$KEY" ] || { echo "no $KEY"; exit 1; }
id=$(openssl pkey -in "$KEY" -pubout -outform DER 2>/dev/null | sha256sum | cut -c1-32 | tr 0-9a-f a-p)
[ "$id" = "$ID" ] || { echo "$KEY gives the ID $id, not $ID"; exit 1; }
ver=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$S/a13-browsing/manifest.json")
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
cp -r "$S/a13-browsing" "$tmp/a13-browsing"
timeout 60 /opt/google/chrome/chrome --headless --no-sandbox --user-data-dir="$tmp/udd" \
	--pack-extension="$tmp/a13-browsing" --pack-extension-key="$KEY" >/dev/null 2>&1 || true
[ -s "$tmp/a13-browsing.crx" ] || { echo "Chrome did not pack the extension"; exit 1; }
install -D -m 644 "$tmp/a13-browsing.crx" "$OUTD/a13-browsing.crx"
cat > "$OUTD/updates.xml" <<EOX
<?xml version='1.0' encoding='UTF-8'?>
<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>
  <app appid='$ID'>
    <updatecheck codebase='file://$CRX_ON_PHONE' version='$ver' />
  </app>
</gupdate>
EOX
echo "a13-browsing.crx $ver ($(stat -c %s "$OUTD/a13-browsing.crx") bytes), updates.xml"
