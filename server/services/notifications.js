// services/notifications.js - Push Notification Service
const axios = require('axios');

class NotificationService {
    constructor() {
        this.fcmServerKey = process.env.FCM_SERVER_KEY;
        this.enabled = !!this.fcmServerKey;
    }

    // Send push notification via Firebase Cloud Messaging
    async sendPushNotification(fcmToken, title, body, data = {}) {
        if (!this.enabled) {
            console.log('Push notifications disabled (no FCM key)');
            return { success: false, reason: 'not_configured' };
        }

        try {
            const response = await axios.post(
                'https://fcm.googleapis.com/fcm/send',
                {
                    to: fcmToken,
                    notification: {
                        title,
                        body,
                        sound: 'sos_alert', // Custom sound file
                        priority: 'high',
                        vibrate: [500, 1000, 500, 1000, 500], // SOS vibration pattern
                        icon: 'ic_sos_notification',
                        color: '#FF0000',
                        channel_id: 'sos_alerts'
                    },
                    data: {
                        ...data,
                        type: 'sos_alert',
                        click_action: 'OPEN_ALERT'
                    },
                    priority: 'high',
                    time_to_live: 0 // Immediate delivery
                },
                {
                    headers: {
                        'Authorization': `key=${this.fcmServerKey}`,
                        'Content-Type': 'application/json'
                    }
                }
            );

            console.log('Push notification sent:', response.data);
            return { success: true, messageId: response.data.message_id };
        } catch (error) {
            console.error('Push notification failed:', error.response?.data || error.message);
            return { success: false, error: error.message };
        }
    }

    // Send to multiple users
    async sendMulticast(recipients, title, body, data = {}) {
        const results = [];
        for (const recipient of recipients) {
            if (recipient.fcmToken && recipient.pushEnabled) {
                const result = await this.sendPushNotification(
                    recipient.fcmToken,
                    title,
                    body,
                    { ...data, alertId: data.alertId }
                );
                results.push({ userId: recipient._id, ...result });
            }
        }
        return results;
    }

    twilioConfig() {
        const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token, TWILIO_FROM: from } = process.env;
        return sid && token && from ? { sid, token, from } : null;
    }

    // In development texts are printed to the server log instead. Never in production:
    // they contain login codes.
    canSendSMS() {
        return !!this.twilioConfig() || process.env.NODE_ENV !== 'production';
    }

    // Rejects if the text could not be sent
    async sendSMS(phoneNumber, message) {
        const twilio = this.twilioConfig();
        if (!twilio) {
            if (!this.canSendSMS()) throw new Error('No SMS provider configured');
            console.log(`[dev] SMS to ${phoneNumber}: ${message}`);
            return;
        }

        await axios.post(
            `https://api.twilio.com/2010-04-01/Accounts/${twilio.sid}/Messages.json`,
            new URLSearchParams({ To: phoneNumber, From: twilio.from, Body: message }),
            { auth: { username: twilio.sid, password: twilio.token }, timeout: 10000 }
        );
    }
}

module.exports = new NotificationService();
