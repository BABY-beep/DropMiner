const crypto = require('crypto');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const randomHex = bytes => crypto.randomBytes(bytes).toString('hex');
const toTime = value => {
    if (!value) return null;
    const time = typeof value === 'number' ? value : Date.parse(value);
    return Number.isFinite(time) ? time : null;
};

/** Finds the first array in an object that looks like a list (for APIs whose shape isn't documented). */
function findArray(value, keys = ['data', 'campaigns', 'livestreams', 'items', 'results']) {
    if (Array.isArray(value)) return value;
    if (!value || typeof value !== 'object') return [];
    for (const key of keys) {
        if (Array.isArray(value[key])) return value[key];
    }
    for (const key of keys) {
        if (value[key] && typeof value[key] === 'object') {
            const nested = findArray(value[key], keys);
            if (nested.length) return nested;
        }
    }
    return [];
}

function formatMinutes(total) {
    total = Math.max(0, Math.round(total));
    const hours = Math.floor(total / 60);
    const minutes = total % 60;
    return hours ? `${hours}h ${minutes}m` : `${minutes}m`;
}

/** Rejects if the promise takes longer than ms (so one stuck request can never freeze an account). */
function withTimeout(promise, ms, label = 'request') {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const error = new Error(`${label} took too long`);
            error.isTimeout = true;
            reject(error);
        }, ms);
    });
    return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

/** True for "no internet" style failures (as opposed to Twitch/Kick answering with an error). */
function isNetworkError(error) {
    const text = `${error?.name || ''} ${error?.message || ''} ${error?.cause?.code || ''} ${error?.code || ''}`;
    return Boolean(error?.isTimeout) || /fetch failed|network|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|UND_ERR|TimeoutError|AbortError|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_NETWORK_CHANGED|ERR_CONNECTION|took too long|socket hang up/i.test(text);
}

/** Runs fn over items, at most `limit` at a time; failures become null. */
async function mapLimit(items, limit, fn) {
    const out = new Array(items.length).fill(null);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const i = next++;
            try { out[i] = await fn(items[i], i); } catch { out[i] = null; }
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
}

/** Remembers answers for a while, so the same question isn't sent to Twitch/Kick again and again. */
class TTLCache {
    constructor(ms) { this.ms = ms; this.map = new Map(); }
    get(key) {
        const hit = this.map.get(key);
        if (!hit) return undefined;
        if (hit.until < Date.now()) { this.map.delete(key); return undefined; }
        return hit.value;
    }
    set(key, value, ms = this.ms) {
        this.map.set(key, { value, until: Date.now() + ms });
        if (this.map.size > 2000) this.map.delete(this.map.keys().next().value);
        return value;
    }
    /** Cached value, or fetch it (failures are not cached). */
    async wrap(key, fetcher, ms) {
        const hit = this.get(key);
        if (hit !== undefined) return hit;
        return this.set(key, await fetcher(), ms);
    }
    clear() { this.map.clear(); }
}

/**
 * A request budget: at most `limit` requests per `windowMs`, spaced at least `gapMs` apart.
 * Callers simply wait their turn, so a burst is spread out instead of hitting a rate limit.
 */
class RateLimiter {
    constructor({ limit = 40, windowMs = 60000, gapMs = 150 } = {}) {
        this.limit = limit; this.windowMs = windowMs; this.gapMs = gapMs;
        this.times = []; this.queue = Promise.resolve(); this.pausedUntil = 0;
    }
    /** Twitch/Kick said "too many requests": hold everything for a while. */
    pause(ms) { this.pausedUntil = Math.max(this.pausedUntil, Date.now() + ms); }
    take() {
        const turn = this.queue.then(async () => {
            for (;;) {
                const now = Date.now();
                if (this.pausedUntil > now) { await sleep(Math.min(this.pausedUntil - now, 60000)); continue; }
                this.times = this.times.filter(t => now - t < this.windowMs);
                const last = this.times[this.times.length - 1] || 0;
                if (this.times.length >= this.limit) { await sleep(this.times[0] + this.windowMs - now + 10); continue; }
                if (now - last < this.gapMs) { await sleep(this.gapMs - (now - last)); continue; }
                this.times.push(now);
                return;
            }
        });
        this.queue = turn.catch(() => {});
        return turn;
    }
    /** Requests sent in the last minute (for the log). */
    used() { const now = Date.now(); return this.times.filter(t => now - t < this.windowMs).length; }
}

module.exports = { sleep, randomHex, toTime, findArray, formatMinutes, withTimeout, isNetworkError, mapLimit, TTLCache, RateLimiter };
