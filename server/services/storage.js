// services/storage.js - Keeps accounts, logins and alerts in PostgreSQL
//
// The server works from Maps in memory. Every second, whatever changed in them is saved, and
// they are filled again when the server starts. Without DATABASE_URL nothing is kept.
const { Pool } = require('pg');

const SAVE_EVERY_MS = 1000;
const CONNECT_ATTEMPTS = 5; // a free database may be asleep
const RETRY_MS = Number(process.env.DATABASE_RETRY_MS) || 3000;
// While an update is installed, the old version keeps running for a moment and may save more
const REFRESH_MS = Number(process.env.STORAGE_REFRESH_MS) || 5000;
const REFRESH_FOR_MS = 2 * 60 * 1000;

const DATES = new Set(['dateOfBirth', 'createdAt', 'expiresAt', 'lastActive', 'timestamp', 'notifiedAt', 'arrivedAt']);
const revive = (key, value) => (DATES.has(key) && typeof value === 'string' ? new Date(value) : value);

// maps: { kind: Map }. onLoad(kind, value) prepares a value that was just loaded.
function createStorage(maps, { onLoad = () => {} } = {}) {
    const url = process.env.DATABASE_URL;
    const pool = url && new Pool({ connectionString: url, max: 3, connectionTimeoutMillis: 10000 });
    pool?.on('error', error => console.error('Database connection lost:', error.message));
    const saved = new Map(); // 'kind/id' -> the JSON in the database
    let saving = null;
    let failing = false;

    // Adds what the database has and this server does not know yet
    async function load() {
        const { rows } = await pool.query('SELECT kind, id, data::text AS json FROM rubisos_records');
        rows.forEach(({ kind, id, json }) => {
            const key = `${kind}/${id}`;
            if (!maps[kind] || maps[kind].has(id) || saved.has(key)) return;
            const value = JSON.parse(json, revive);
            onLoad(kind, value);
            maps[kind].set(id, value);
            saved.set(key, JSON.stringify(value));
        });
    }

    // Rejects when the data cannot be read: starting without it would let new accounts replace old ones
    async function start() {
        if (!pool) {
            console.warn('⚠️ No DATABASE_URL: accounts are lost when the server restarts (see DEPLOY.md)');
            return;
        }
        for (let attempt = 1; ; attempt++) {
            try {
                await pool.query(`CREATE TABLE IF NOT EXISTS rubisos_records (
                    kind text NOT NULL, id text NOT NULL, data jsonb NOT NULL, PRIMARY KEY (kind, id)
                )`);
                await load();
                break;
            } catch (error) {
                console.error(`Database not available (attempt ${attempt}):`, error.message);
                if (attempt === CONNECT_ATTEMPTS) throw error;
                await new Promise(resolve => setTimeout(resolve, RETRY_MS));
            }
        }
        console.log(`💾 Permanent storage: ${maps.users.size} accounts loaded`);

        setInterval(save, SAVE_EVERY_MS).unref();
        const refresh = setInterval(() => load().catch(error => console.error('Refresh failed:', error.message)), REFRESH_MS).unref();
        setTimeout(() => clearInterval(refresh), REFRESH_FOR_MS).unref();
    }

    async function saveChanges() {
        let firstError = null; // one bad record must not keep the others from being saved
        const attempt = (query) => query.catch(error => { firstError = firstError || error; return null; });
        const current = new Map();
        Object.entries(maps).forEach(([kind, map]) => map.forEach((value, id) => {
            current.set(`${kind}/${id}`, { kind, id, json: JSON.stringify(value) });
        }));
        for (const [key, { kind, id, json }] of current) {
            if (saved.get(key) === json) continue;
            const isSaved = await attempt(pool.query(
                `INSERT INTO rubisos_records (kind, id, data) VALUES ($1, $2, $3)
                 ON CONFLICT (kind, id) DO UPDATE SET data = EXCLUDED.data`, [kind, id, json]
            ));
            if (isSaved) saved.set(key, json);
        }
        for (const [key, json] of saved) {
            if (current.has(key) || json === null) continue;
            const slash = key.indexOf('/');
            const isDeleted = await attempt(
                pool.query('DELETE FROM rubisos_records WHERE kind = $1 AND id = $2', [key.slice(0, slash), key.slice(slash + 1)])
            );
            if (isDeleted) saved.set(key, null); // remembered, so that a refresh does not bring it back
        }
        if (firstError) throw firstError;
    }

    // Never rejects: what could not be saved is tried again a second later
    function save() {
        if (!pool) return Promise.resolve();
        saving = saving || saveChanges().then(() => {
            if (failing) console.log('💾 Saving works again');
            failing = false;
        }, error => {
            if (!failing) console.error('Could not save, trying again:', error.message);
            failing = true;
        }).finally(() => { saving = null; });
        return saving;
    }

    // Saves everything, including changes made while an earlier save was running
    async function stop() {
        await save();
        await save();
        await pool?.end();
    }

    return { start, stop };
}

module.exports = { createStorage };
