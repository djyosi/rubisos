# rubiSOS roadmap

## To do

### Secret "I'm not really safe" signal
- [ ] Someone who is forced to end their alert can warn the helpers without it showing on their screen

## Done

- Sleep time for helpers, 23:00 to 07:00 until they choose otherwise (`server/services/sleep.js`). An SOS asks the people
  who are awake first. If nobody comes within a minute, or nobody is awake, it wakes the 5 closest sleeping people within
  3 km, then 5 more every minute. Each can choose never to be woken. Nobody is woken twice for the same SOS.
- A helper can pause their own alerts for 8 hours. The emergency center can do it for them too.
- Only the SOS itself makes a sound for people who have not answered. The street address, "enough help" and "it is over"
  replace it silently.

- Live "find the caller" map within 300 m: both people, distance, direction, a compass arrow, GPS accuracy, and
  "Make their phone ring" (not for Violence or threat, Break-in and Feeling unsafe). In the web app both phones
  need rubiSOS open on the screen, and GPS is good to about 5-10 m outdoors and worse indoors.

## Next phase: App Store app

The iPhone app is in `phone-app/`, see its README.

- [ ] Try it on a real iPhone, with the phone locked and with Waze open (free, from a Mac with Xcode)
- [ ] Apple Developer account ($99 a year), for alerts in the app, TestFlight and the App Store
- [ ] The same for Android
- [ ] Find the caller at close range by pointing the phone, on iPhones that support it
