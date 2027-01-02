# Finding bugs with the logs

Everything ends up in one place, the log of the server: what the server does, and what the phones, the iPhone app
and the emergency center report about themselves. On Render: the service, then **Logs**. The free plan keeps them for
**7 days**. What happened to an SOS also stays in the emergency center, in its history.

## Questions the logs answer

| Question | Search for | Look at |
|---|---|---|
| What happened with this SOS? | `sos=8705a04e` | Every step, from every phone |
| Why did someone not hear an alert? | `sos=...`, then their `user=...` | `helper asked` or the reasons in `search for helpers`, then `push accepted` or `push failed`, `push shown`, `alert seen`, `Siren: BLOCKED` |
| Why did an SOS not go out, or not end? | `SOS not sent yet`, `SOS did not end` | `error=`, and whether the phone was `connected` |
| Why can someone not log in? | `login` | `login refused why=...` |
| Why was someone not asked? | `search for helpers` | `notAdult` did not confirm to be 18 or older, `blocked` by the center, `apart` after a report |
| Is something broken? | `ERROR` or `WARN` | `at=` is the place in the code |
| Was the server asleep or restarted? | `server started` | `SOS still open`, and `SOS check is late` |

## How to read a line

    WARN 📱 SOS did not end app=web user=c47fe262 page=0694143e ago=65s sos=8705a04e error="no answer"

- `ERROR`: something is broken. `WARN`: something did not go as it should. Nothing in front: normal.
- `sos`, `user`, `operator`: the first 8 characters of the id. `new-...` is a phone without an account, and changes
  with every restart.
- `📱` came from a device: `app` is `web`, `iphone`, `center` or `worker` (push messages while the app is closed).
  `page` is one visit: search for it to see all that page did.
- `ago`: the phone had to keep it for this long, mostly without a connection. It happened that much earlier than the
  time of the line. After a bad connection the same line can come twice.
- `helper asked ... devices=0 appOpen=true`: only the open app could tell them.
- `search for helpers ... tooFar=2 asleep=1`: how many people were not asked, and why. `SOS woken` and `woken=true` are
  helpers who were asked in their sleep time; `quiet=true` means that their phone made no sound.
- `push accepted`: Apple or Google took the message. Only `push shown` or `alert seen` means it reached the phone.
  The iPhone app does not report `push shown`.

Two timeline words: `says-arrived` is a helper whose location did not confirm it, `asked` is the question
"Do you still need help?".

## What is never in the log

Names, phone numbers, addresses, positions, descriptions, medical details, passwords and login codes. When you add a line:

- On the server use `log.info`, `log.warn` or `log.error` from `server/services/log.js`, never `console.log`.
  On the pages use `logEvent` or `logProblem` from `client/log.js`. `console.error` there is reported by itself.
- The event is a fixed text. Put what differs in the fields, and use `describeId` or `shortId` for ids.
- Numbers, positions and email addresses in error messages are hidden automatically, but names are not. That is only a safety net.
- `tests/logs.test.js` checks a whole SOS for private things.

**Exception:** while no way to send login codes is set up, and `NODE_ENV` is not `production`, the server prints the text
message with the phone number and the code (`[dev] SMS`), so that testers can log in. This must be off before real people
use the app.

The ids still belong to a person, so the log is personal data: mention it, and the 7 days, in the privacy notice.

## iPhone app

It sends its notes along with the next location, so they appear only while someone is on their way. With the phone connected
to a Mac, Xcode shows them at once (`Journey: ...`). Crashes of the app itself are in Xcode, under Window, Organizer.
