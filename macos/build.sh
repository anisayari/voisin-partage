#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
dest="dist/Voisin.app/Contents"
mkdir -p "$dest/MacOS" "$dest/Resources/service"
for arch in arm64 x86_64; do
  swiftc -swift-version 5 -parse-as-library -target "$arch-apple-macos13.0" macos/Voisin.swift -o "dist/menu-$arch"
done
lipo -create dist/menu-{arm64,x86_64} -output "$dest/MacOS/Voisin"
version="$(node -p 'process.version')"
base="https://nodejs.org/dist/$version"
curl -fsSL "$base/SHASUMS256.txt" -o dist/checksums
for arch in arm64 x64; do
  package="node-$version-darwin-$arch"
  curl -fsSL "$base/$package.tar.gz" -o "dist/$package.tar.gz"
  (cd dist && grep -F "  $package.tar.gz" checksums | shasum -a 256 -c - && tar xzf "$package.tar.gz" "$package/bin/node" "$package/LICENSE")
done
lipo -create dist/node-"$version"-darwin-{arm64,x64}/bin/node -output "$dest/Resources/node"
cp "dist/node-$version-darwin-arm64/LICENSE" "$dest/Resources/Node-LICENSE"
cp -R *.js package*.json public node_modules "$dest/Resources/service/"
cat > "$dest/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>fr.voisin.partage</string>
<key>CFBundleName</key><string>Voisin</string>
<key>CFBundleExecutable</key><string>Voisin</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>2</string>
<key>CFBundleShortVersionString</key><string>1.1</string>
<key>LSMinimumSystemVersion</key><string>13.0</string>
<key>LSUIElement</key><true/>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/><key>NSExceptionDomains</key><dict><key>127.0.0.1</key><dict><key>NSExceptionAllowsInsecureHTTPLoads</key><true/></dict></dict></dict>
<key>NSLocalNetworkUsageDescription</key><string>Échanger des fichiers avec tes appareils sur ton réseau domestique.</string>
</dict></plist>
PLIST
codesign --force --sign - "$dest/Resources/node"
codesign --force --sign - dist/Voisin.app
codesign --verify --deep --strict dist/Voisin.app
ditto -c -k --keepParent dist/Voisin.app dist/Voisin-macOS.zip
