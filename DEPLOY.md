# 🆘 HelpHood - Production Deployment

## 📋 What's Been Built

### ✅ Server Features
- **Node.js + Express** backend
- **Socket.io** for real-time communication
- **Real GPS tracking** with live location updates
- **Haversine formula** for accurate distance calculation
- **Auto-calculated ETA** based on distance
- **Broadcast alerts** to nearby users (within 10km radius)
- **Response tracking** - sender sees who responded
- **Navigation integration** - opens Waze/Google Maps/Apple Maps

### ✅ Client Features
- **GPS geolocation** with high accuracy
- **Real-time position updates**
- **Full-screen emergency alerts**
- **One-tap response** ("I'm coming" / "Can't help")
- **Call button** to contact sender
- **Navigation auto-launch**
- **Works on mobile** (iOS/Android)

## 🚀 Deployment Options

### Option 1: Render.com (Recommended - FREE)

1. **Create Render account:** https://render.com

2. **Create new Web Service:**
   - Connect your GitHub repo
   - Or deploy from local files

3. **Settings:**
   - Build Command: `cd server && npm install`
   - Start Command: `cd server && npm start`
   - Environment: Node

4. **Environment Variables:**
   - `PORT`: 3000 (Render sets this automatically)
   - `NODE_ENV`: production
   - **Login codes: at least one of these two ways is required.** Without one, nobody can log in when
     `NODE_ENV` is `production`. A way is on as soon as all its settings are there:
     - **WhatsApp:** `WHATSAPP_NUMBER`, `WHATSAPP_PHONE_ID`, `WHATSAPP_TOKEN`, `WHATSAPP_APP_SECRET`,
       `WHATSAPP_VERIFY_TOKEN`. See "WhatsApp login" below.
     - **Text message:** `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM`. Numbers from every
       country are accepted, so allow only the countries you serve in Twilio's SMS geographic
       permissions, or abuse could run up your bill.
   - `LOGIN_METHODS`: optional, `whatsapp`, `sms` or `whatsapp,sms` (default). Switches a way off
     without removing its settings. With both, WhatsApp comes first and text is offered as a backup.
   - `AUTH_CODES_PER_IP`: optional, login codes one address may request per hour (default 20)

   - `DATABASE_URL`: the address of a PostgreSQL database, where accounts, logins and alerts are kept.
     Any provider works. Without it, everything is lost whenever the server restarts. The table is
     created automatically. If the database cannot be reached, the server does not start.
   - `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` (optional): keys for push notifications. Otherwise they
     are created once and kept in the database.
   - `CONTACT_EMAIL`: where people can ask about their data. It is shown on the privacy page, and needed before the
     launch.
   - `APPLE_PUSH_KEY`, `APPLE_PUSH_KEY_ID`, `APPLE_TEAM_ID` (optional): alerts in the iPhone app, see
     `phone-app/README.md`.

   - `OPERATOR_PHONES`, `CENTER_PASSWORD`: open the emergency center at `/center`. The first lists the
     phone numbers of the operators, separated by commas; the second is a password of at least 12
     characters. Operators need the password and a login code, every 12 hours. Without both settings
     the center stays closed. Logins, opened alerts and everything operators do are recorded (button "Who looked").
     Operators can handle an alert, alert helpers up to 25 km away, write notes, end an alert and see statistics.
     **Reports** there shows what people report about each other, and blocks or unblocks someone. Nobody is warned
     when a report comes in, so look there every day.
     **Test mode** there limits an SOS from chosen testers to the other testers, for 8 hours.
     The map comes from OpenStreetMap, which can see which area an operator is looking at.

   Outside production, login codes are printed in the server log when neither way is set up.

5. **Deploy!** You'll get a public URL like `https://rubisos.onrender.com`

### Option 2: Railway.app (FREE)

1. **Create Railway account:** https://railway.app

2. **Create new project:**
   - Upload files or connect GitHub

3. **Deploy automatically**

### Option 3: Heroku (FREE tier available)

```bash
# Install Heroku CLI
brew install heroku

# Login
heroku login

# Create app
cd /Users/yosi/clawd/projects/rubisos
heroku create rubisos-emergency

# Deploy
git init
git add .
git commit -m "Initial deploy"
git push heroku main
```

## 💬 WhatsApp login

The person taps **Open WhatsApp** and sends us the message that is ready there. We answer with a code,
which they type in the app. The code goes only to the phone number that is logging in, so tricking
someone into sending the message does not log anyone else in. As with any login code, people must not
pass it on; the message warns them.

Receiving messages is free. Our answers are free for the first 1,000 a month per number; after that
Meta delivers them only with a payment method on file.

| Setting | What it is | Where it comes from |
|---|---|---|
| `WHATSAPP_NUMBER` | The app's WhatsApp number, with country code | The number added at Meta |
| `WHATSAPP_PHONE_ID` | Meta's ID of that number ("Phone number ID") | Meta app: WhatsApp, API setup |
| `WHATSAPP_TOKEN` | Permanent access token | Meta Business settings: System users |
| `WHATSAPP_APP_SECRET` | Proves that messages really come from Meta | Meta app: App settings, Basic |
| `WHATSAPP_VERIFY_TOKEN` | Any long random text you make up | Entered at Meta too, with the webhook |

At Meta, set the webhook's callback URL to `https://<your address>/api/whatsapp/webhook` and subscribe
to the `messages` field. To change the number later, change `WHATSAPP_NUMBER` and `WHATSAPP_PHONE_ID`
together and restart. Nobody has to log in again.

## 🍏 Demo login for Apple's reviewer

Set `DEMO_CODE` to 6 digits you make up, and restart. Then the number `+447700900900` logs in with that code. It is off
without this setting.

It opens a second server inside the first (`server/demo/`), with its own accounts in memory and simulated neighbours
around the reviewer. It has no access to our database, and nothing there reaches a real person. Every login gets a new
account; a restart ends them all. Its lines in the log start with `🍏 demo |`. Give the code only to Apple, and change it
after the review. What to write to Apple is in `phone-app/store/`.

## 📱 Testing on Mobile

Once deployed, access the app on your phone:

```
https://your-app-url.com
```

**Features to test:**
1. Register with name & phone
2. Allow GPS location
3. Send SOS alert
4. On another phone, receive the alert
5. Tap "I'm coming"
6. Navigation opens automatically!

## 🔧 Local Testing

```bash
cd /Users/yosi/clawd/projects/rubisos/server
npm install
npm start

# Open http://localhost:3000
```

## 💰 Costs

| Service | Cost |
|---------|------|
| Render | FREE (sleeps after 15 min inactivity) |
| Railway | FREE ($5 credit/month) |
| Heroku | FREE (but limited) |
| PostgreSQL (for example Neon) | FREE plan available |

## 🎯 Next Steps

Want me to:
1. **Deploy to Render now?** (Need your Render account)
2. **Add a database** (set `DATABASE_URL`, see above)
3. **Add push notifications?** (Firebase Cloud Messaging)
4. **Add user authentication?** (Phone number verification)

Let me know which one! 🚀
