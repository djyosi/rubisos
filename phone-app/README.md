# The iPhone app

The same HelpHood pages as in the browser (`server.url` in `capacitor.config.json`), inside a real app made with
[Capacitor](https://capacitorjs.com). Changes to `client/` reach it at once. Only changes in this folder need a new build.

**Now it opens the test site.** Before real users get it, change the address there and in `www/offline.html`.

What the app adds:

- **Location with the phone locked or Waze open** (`ios/App/App/JourneySharing.swift`). It starts when a helper accepts
  an SOS and stops when they arrive or withdraw, or the alert ends: the page tells it, and so does every answer of the
  server (`POST /api/users/journey-location`), as iOS may have stopped the page. At most 2 hours after the app was last
  opened. It uses the "While Using the App" permission, and iOS shows that location is in use. Closing the app by swiping
  it away stops it: iOS leaves no way around that.
- **Alerts through Apple** (`server/services/apple-push.js`), as web push does not exist inside an app.
- **A screen for when there is no connection** (`www/offline.html`), with a button to call 112.

The page notices that it runs in the app in `client/phone-app.js`.

## Try it on your own iPhone, free

Needs a Mac with Xcode 27 and Node 24, and a normal Apple Account. In this folder: `npm ci` and `npm run open`.
In Xcode choose App > Signing & Capabilities > your "Personal Team", connect the iPhone and press Run.
Apple's limits: it works for 7 days, then press Run again; only on your own phones; and **no alerts through Apple**. So
keep the Home Screen icon for alerts. The app says this too. A "Debug" build leaves out what a free account cannot sign.

## With a paid Apple Developer account

1. In the developer account, create a key for Apple Push Notifications service (APNs) and set `APPLE_PUSH_KEY` (the text of
   the .p8 file), `APPLE_PUSH_KEY_ID` and `APPLE_TEAM_ID` on the server.
2. Xcode: Product > Archive, and upload it. TestFlight gives it to testers.
3. The App Store page is ready in `store/`: texts, pictures, privacy answers and the notes for the reviewer.

The App Store reviews apps by hand. It can refuse an app that is "only a website" (guideline 4.2); the location in the
background and the alerts are what make this one more than that.

## Tests

`tests/phone-app.test.js` tests the page and the server with a pretend app. On GitHub, `simulator-test.js` runs the real
app on a simulated iPhone: it accepts an SOS, opens another app, and checks that locations keep coming and then stop.
A simulated phone does not sleep like a real one. `real-phone-test.js` does the same on a real iPhone that lies still: it
opens Waze, waits until the phone has locked, and lets the caller come closer instead. It uses a separate app, "HelpHood
test", and a server on your Mac, so nobody is alerted. First `npm ci` here and in the folders above and `server`, then:

    TEAM=<team id> MAC=<the Mac's address in your Wi-Fi> ./build-for-real-phone.sh <iPhone id>
    node real-phone-test.js <iPhone id>

`xcrun devicectl list devices` shows the iPhone's id.

## Android

Not built yet. A web app on Android cannot share its location in the background either. The page and the server are
ready: it needs `@capacitor/android`, a `JourneyLocation` plugin with a foreground service, and Firebase for the alerts.
