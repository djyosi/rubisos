# 🆘 rubiSOS - Production Deployment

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
   - `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM`: **required**, used to text
     login codes. Without them nobody can log in when `NODE_ENV` is `production`.
     Numbers from every country are accepted, so allow only the countries you serve in
     Twilio's SMS geographic permissions, or abuse could run up your bill.
   - `AUTH_CODES_PER_IP`: optional, login codes one address may request per hour (default 20)

   - `DATABASE_URL`: the address of a PostgreSQL database, where accounts, logins and alerts are kept.
     Any provider works. Without it, everything is lost whenever the server restarts. The table is
     created automatically. If the database cannot be reached, the server does not start.
   - `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` (optional): keys for push notifications. Otherwise they
     are created once and kept in the database.

   - `OPERATOR_PHONES`, `CENTER_PASSWORD`: open the emergency center at `/center`. The first lists the
     phone numbers of the operators, separated by commas; the second is a password of at least 12
     characters. Operators need the password and a texted code, every 12 hours. Without both settings
     the center stays closed. Logins and opened alerts are recorded (button "Who looked").
     The map comes from OpenStreetMap, which can see which area an operator is looking at.

   Outside production, login codes are printed in the server log instead of being texted.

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
