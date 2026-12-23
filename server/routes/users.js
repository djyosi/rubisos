// routes/users.js - User Management Routes
const express = require('express');
const router = express.Router();
const User = require('../models/User');
const GeoService = require('../services/geolocation');

// Registration and login live in index.js. These routes run behind its session check.

// Update user location
router.post('/location', async (req, res) => {
    try {
        const { phone, lat, lng, accuracy } = req.body;

        const user = await User.findOneAndUpdate(
            { phone },
            {
                currentLocation: { lat, lng, accuracy, timestamp: new Date() },
                lastActive: new Date(),
                isOnline: true
            },
            { new: true }
        );

        if (!user) {
            return res.status(404).json({ success: false, error: 'User not found' });
        }

        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Update user settings
router.patch('/settings', async (req, res) => {
    try {
        const { phone, alertRadius, alertTypes, pushEnabled } = req.body;

        const updates = {};
        if (alertRadius !== undefined) updates.alertRadius = alertRadius;
        if (alertTypes !== undefined) updates.alertTypes = alertTypes;
        if (pushEnabled !== undefined) updates.pushEnabled = pushEnabled;

        const user = await User.findOneAndUpdate(
            { phone },
            updates,
            { new: true }
        );

        if (!user) {
            return res.status(404).json({ success: false, error: 'User not found' });
        }

        res.json({ success: true, settings: updates });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Update profile
router.patch('/profile', async (req, res) => {
    try {
        const { phone, name, email, bloodType, medicalNotes, emergencyContact } = req.body;

        // Only these fields may be changed
        const updates = Object.fromEntries(
            Object.entries({ name, email, bloodType, medicalNotes, emergencyContact })
                .filter(([, value]) => value !== undefined)
        );

        const user = await User.findOneAndUpdate(
            { phone },
            updates,
            { new: true }
        );

        if (!user) {
            return res.status(404).json({ success: false, error: 'User not found' });
        }

        res.json({
            success: true,
            user: {
                id: user._id,
                phone: user.phone,
                name: user.name,
                email: user.email,
                bloodType: user.bloodType,
                medicalNotes: user.medicalNotes,
                emergencyContact: user.emergencyContact
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get nearby users (for testing/admin)
router.get('/nearby', async (req, res) => {
    try {
        const { lat, lng, radius = 10 } = req.query;

        if (!lat || !lng) {
            return res.status(400).json({ success: false, error: 'lat and lng required' });
        }

        const query = GeoService.getNearbyQuery(parseFloat(lat), parseFloat(lng), parseFloat(radius));
        query.isOnline = true;
        query.canReceiveAlerts = true;

        const users = await User.find(query).select('name phone currentLocation');

        res.json({
            success: true,
            count: users.length,
            users: users.map(u => ({
                id: u._id,
                name: u.name,
                distance: GeoService.calculateDistance(
                    parseFloat(lat), parseFloat(lng),
                    u.currentLocation.lat, u.currentLocation.lng
                ).toFixed(1)
            }))
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

module.exports = router;
