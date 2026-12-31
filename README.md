# 🆘 HelpHood - Emergency Safety App

The name people see is set in `client/app-name.js`. The repository, the web address, and what is stored on
phones and in the database keep the earlier name, rubiSOS.

## One-tap SOS for immediate danger

### Problem
When you're in danger (burglary, robbery, assault), calling 911 takes too long:
- Unlock phone
- Open dialer
- Type number
- Explain situation
- Give location

**Seconds matter in emergencies.**

### Solution
One-tap SOS button that instantly:
1. 🚨 Sends your location to nearby helpers
2. 📱 Alerts emergency contacts
3. 🎥 Records video evidence (optional)
4. 🔊 Activates loud alarm (deterrent)

---

## 🧪 Tests

```bash
npm install && npm install --prefix server
npx playwright install chromium   # first time only
npm test
```

---

## 🎯 MVP Features (Week 1-2)

- [ ] Panic button (one-tap)
- [ ] GPS location sharing
- [ ] Push notifications to nearby users
- [ ] User registration (name, photo, contacts)
- [ ] Basic map showing nearby helpers

See [ROADMAP.md](ROADMAP.md) for what is planned next.

## 🔮 Phase 2 Features

- [ ] Live video streaming
- [ ] Chat with responders
- [ ] Police integration
- [ ] Community verification
- [ ] Safe zone network

---

## 💰 Business Model

**Free:**
- Basic SOS
- 3 emergency contacts
- 1km radius

**Premium ($5/month):**
- Unlimited contacts
- 5km+ radius
- Video recording
- Priority alerts
- Fake call feature

---

## 🛠️ Tech Stack (Proposed)

**Mobile App:**
- React Native (iOS + Android)
- or Flutter

**Backend:**
- Firebase (auth, database, push notifications)
- or Node.js + PostgreSQL

**Real-time:**
- WebSockets for live location
- Firebase Cloud Messaging

**Maps:**
- Google Maps API
- or Mapbox

---

## 📊 User Flow

```
1. Install app → Register → Add photo + contacts
2. Emergency happens → Tap SOS button
3. Location sent → Nearby users notified
4. Helpers see: Name, photo, location, emergency type
5. Help arrives
```

---

## ⚠️ Privacy & Safety

- User location only shared during active SOS
- End-to-end encryption
- Option to hide exact address (show general area)
- Report false alarms

---

*Started: February 10, 2026*

---

## 📏 Who receives an SOS

1. People within 1 km are alerted first.
2. If nobody says they are coming within a minute, it goes to people within 3 km.
   With fewer than 3 people within 1 km, this happens immediately.

3. Once 3 people are coming, or someone has arrived, nobody else is asked and the other phones
   are told that enough people are helping. The caller can still ask for more help, and if
   everyone drops out, people are asked again.

A helper is **nearby** within 300 m of the caller, and has **arrived** when their location says so: after
they stay within 30 m for 10 seconds, or when they tap "I've Arrived" within 50 m (up to 100 m with weak GPS).
A tap further away shows as "says they have arrived, not confirmed", until their location or the caller
confirms it. The distances are in `server/services/arrival.js`.

An alert ends when the caller says they are safe or that it was a false alarm, or when a helper
who has arrived ends it (the caller can reopen it). It never ends by itself: after an hour the
caller is asked whether they still need help, and after 5 minutes without an answer the helpers
are told.

When an alert ends, everyone who was coming gets a message to turn back, which stays until they
confirm it. The caller sees who has read it.

People whose location is unknown are included in the second step. The distances and the
delay are set at the top of the alert code in `server/index.js`.
