# The App Store page

Everything App Store Connect asks for. Nothing here is sent by itself: there is no Apple account yet.

- `en-GB/*.txt`: the texts, one file for each field. `tests/store.test.js` checks Apple's limits.
- `review-notes.txt`: "Notes" under App Review information.
- `pictures.js`: makes the pictures from the real app in `phone-app/pictures/app-store/`. Run it again when the app changes.
- `../ios/App/App/PrivacyInfo.xcprivacy`: the same privacy answers, for inside the app.

## Fields

| Field | Answer |
| --- | --- |
| Category | Lifestyle, second: Social Networking. Not Medical: we give no medical information. |
| Price, countries | Free. United Kingdom only, to start. |
| Support URL | `https://<address>/support.html` |
| Privacy policy URL | `https://<address>/privacy.html` |
| Sign-in | User name `+447700900900`, password: the `DEMO_CODE` set on the server |
| Release | By hand after the approval |

## Privacy answers ("App Privacy")

Data is collected: yes. Every type below: purpose **App Functionality** only, **linked** to the person, **not** used for tracking.

| Apple's type | What it is here |
| --- | --- |
| Name | The name on the account |
| Phone Number | To log in, and for the two people of an SOS |
| Email Address | Optional, in the profile |
| Physical Address | Optional, at registration |
| Other User Contact Info | The optional emergency contact |
| Health | Optional blood type and medical notes |
| Precise Location | While the app is open, and on the way to someone |
| Other User Content | The words in an SOS and in a report |
| User ID | The account's id |
| Device ID | The phone's address for notifications |
| Product Interaction | Whether an alert was seen and what was answered |
| Other Diagnostic Data | The technical record for finding faults |
| Other Data Types | Date of birth, the 18+ answer, sleep times, settings, who is kept apart or blocked |

When the app keeps something new, change this list, `PrivacyInfo.xcprivacy` and `client/privacy.html` together.

## Age rating answers

- Yes: **Messaging and Chat** (who asks for help writes to those who are asked), **User-Generated Content** (the same
  words) and **Shared Location**.
- Infrequent: **Medical or Treatment Information** (an SOS can be medical, and helpers may see medical notes).
- No or none: everything else. That includes Age Assurance: we ask whether helpers are 18, we do not verify it.

By Apple's table this gives **13+**, like GoodSAM Responder, a similar app.

## Before sending it in

1. An always-on server with its own address, in `capacitor.config.json` and `www/offline.html`. Set `CONTACT_EMAIL`, the
   `APPLE_*` keys and `DEMO_CODE` there.
2. Log in with the demo number on that server, and go through `review-notes.txt`.
3. Run `pictures.js` again and look at the pictures.
4. Keep the server running and unchanged during the review: a restart logs the reviewer out of the demo.
