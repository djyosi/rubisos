#!/bin/sh
# Builds "HelpHood test", an app of its own next to the real one, for real-phone-test.js. It talks only to this Mac.
# Works in a copy, so the project stays as it is. Usage: TEAM=<Apple team id> MAC=<this Mac's address> ./build-for-real-phone.sh <iPhone id>
set -eu
cd "$(dirname "$0")"
: "${TEAM:?}" "${MAC:?}" "${1:?}"
copy=$(pwd)/build-real-phone
mkdir -p "$copy"
rsync -a --delete --exclude /build --exclude /build-phone --exclude /build-real-phone --exclude /pictures --exclude /products ./ "$copy/"
cd "$copy"
node -e '
    const fs = require("fs");
    const config = JSON.parse(fs.readFileSync("capacitor.config.json"));
    config.server.url = `http://${process.env.MAC}:4600`;
    fs.writeFileSync("capacitor.config.json", JSON.stringify(config));'
npx cap sync ios
sed -i '' 's/app\.helphood\.phone;/app.helphood.phone.test;/' ios/App/App.xcodeproj/project.pbxproj
plutil -replace CFBundleDisplayName -string 'HelpHood test' ios/App/App/Info.plist
plutil -replace NSAppTransportSecurity -json '{"NSAllowsArbitraryLoads":true}' ios/App/App/Info.plist
plutil -replace NSLocalNetworkUsageDescription -string 'The test talks to your Mac.' ios/App/App/Info.plist
xcodebuild -project ios/App/App.xcodeproj -scheme App -configuration Debug -destination "id=$1" -derivedDataPath products \
    -allowProvisioningUpdates DEVELOPMENT_TEAM="$TEAM" CODE_SIGN_STYLE=Automatic build
echo "Built: $copy/products/Build/Products/Debug-iphoneos/App.app"
