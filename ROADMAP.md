# rubiSOS roadmap

## To do

### Quiet hours at night for helpers
Some helpers do not want alerts while they sleep. To think through before building:
- [ ] Does each helper choose their own hours, and is it off until they do?
- [ ] Can they still choose to be woken for the most serious types, or for someone very close by?
- [ ] Do the caller and the emergency center see how many helpers are really available at night?
- [ ] What happens when everyone nearby has quiet hours: search further away, or wake them after all?

(The emergency center can already pause a helper for 8 hours.)

### Secret "I'm not really safe" signal
- [ ] Someone who is forced to end their alert can warn the helpers without it showing on their screen

## Done

- Live "find the caller" map within 300 m: both people, distance, direction, a compass arrow, GPS accuracy, and
  "Make their phone ring" (not for Violence or threat, Break-in and Feeling unsafe). In the web app both phones
  need rubiSOS open on the screen, and GPS is good to about 5-10 m outdoors and worse indoors.

## Next phase: App Store app

The iPhone app is in `phone-app/`, see its README.

- [ ] Try it on a real iPhone, with the phone locked and with Waze open (free, from a Mac with Xcode)
- [ ] Apple Developer account ($99 a year), for alerts in the app, TestFlight and the App Store
- [ ] The same for Android
- [ ] Find the caller at close range by pointing the phone, on iPhones that support it
