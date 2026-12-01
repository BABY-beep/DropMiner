// Kick web API, called through the account's own Chromium session (same cookies and network
// stack as the kick.com tab you logged in with). If Cloudflare challenges a background request,
// the call is repeated from inside a hidden kick.com page.
const fs = require('fs');
const path = require('path');
const { session, BrowserWindow, app } = require('electron');
const { findArray, toTime, sleep, withTimeout, RateLimiter } = require('../util');

class KickAuthError extends Error { constructor(message) { super(message); this.isAuth = true; } }

class KickApi {
    constructor({ partition, log }) {
        this.partition = partition;
        this.ses = session.fromPartition(partition);
        this.log = log;
        this.page = null;
    }

    async token() {
        const cookies = await this.ses.cookies.get({ name: 'session_token' });
        const cookie = cookies.find(item => /kick\.com$/i.test(item.domain.replace(/^\./, '')));
        return cookie?.value ? decodeURIComponent(cookie.value) : null;
    }

    async request(url, { method = 'GET', body } = {}) {
        // At most 30 Kick requests a minute for this account, spaced out.
        if (!this.limiter) this.limiter = new RateLimiter({ limit: 30, windowMs: 60000, gapMs: 250 });
        await this.limiter.take();
        const token = await this.token();
        if (!token) throw new KickAuthError('Kick login expired');
        const headers = {
            Accept: 'application/json',
            Authorization: `Bearer ${token}`,
            Referer: 'https://kick.com/',
            Origin: 'https://kick.com'
        };
        if (body) headers['Content-Type'] = 'application/json';

        let status = 0;
        let text = '';
        try {
            const response = await this.ses.fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, credentials: 'include', signal: AbortSignal.timeout(20000) });
            status = response.status;
            text = await withTimeout(response.text(), 20000, 'Kick');
        } catch (error) {
            this.log.debug(`Kick fetch failed (${error.message}), trying in page.`);
        }

        const blocked = !status || status === 403 && /<html|cloudflare|challenge/i.test(text);
        if (blocked) {
            ({ status, text } = await withTimeout(this.requestInPage(url, { method, headers, body }), 45000, 'Kick')
                .catch(error => ({ status: 0, text: String(error.message) })));
            text = String(text || '');
        }
        if (!status) throw new Error(`Could not reach Kick (${text.slice(0, 120) || 'no answer'})`);
        if (status === 401) throw new KickAuthError('Kick login expired');
        if (status === 429) {
            this.limiter.pause(60000);
            if (Date.now() - (this.slowDownLogged || 0) > 10 * 60 * 1000) {
                this.slowDownLogged = Date.now();
                this.log.warn('Kick asked DropMiner to slow down, pausing requests for a minute.');
            }
        }
        if (status < 200 || status >= 300) {
            const error = new Error(`Kick ${method} ${new URL(url).pathname} HTTP ${status}`);
            error.status = status;
            error.body = text.slice(0, 300);
            throw error;
        }
        try {
            return text ? JSON.parse(text) : {};
        } catch {
            throw new Error(`Kick returned non-JSON for ${new URL(url).pathname}`);
        }
    }

    async requestInPage(url, { method, headers, body }) {
        // The hidden kick.com page is renewed every few hours so it can't grow forever.
        if (this.page && !this.page.isDestroyed() && Date.now() - (this.pageAt || 0) > 4 * 3600 * 1000) this.close();
        if (!this.page || this.page.isDestroyed()) {
            this.pageAt = Date.now();
            this.page = new BrowserWindow({
                show: false,
                skipTaskbar: true,
                focusable: false,
                webPreferences: { offscreen: true, partition: this.partition, contextIsolation: true, sandbox: true }
            });
            this.page.webContents.setAudioMuted(true);
            this.page.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
            this.page.webContents.on('render-process-gone', () => this.close());
            await withTimeout(this.page.loadURL('https://kick.com/robots.txt'), 30000, 'Kick page').catch(() => {});
            await sleep(1500);
        }
        const script = `fetch(${JSON.stringify(url)}, {
            method: ${JSON.stringify(method)},
            headers: ${JSON.stringify(headers)},
            body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'},
            credentials: 'include'
        }).then(r => r.text().then(text => ({ status: r.status, text }))).catch(e => ({ status: 0, text: String(e) }))`;
        if (!this.page || this.page.isDestroyed()) return { status: 0, text: 'page closed' };
        return this.page.webContents.executeJavaScript(script);
    }

    close() {
        if (this.page && !this.page.isDestroyed()) this.page.destroy();
        this.page = null;
    }

    dump(name, json) {
        // Saves the last raw answer of each endpoint, so parsing can be fixed if Kick changes its API.
        try {
            const dir = path.join(app.getPath('userData'), 'debug');
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, `kick-${name}.json`), JSON.stringify(json, null, 2));
        } catch {
            // ignore
        }
    }

    // ---- endpoints -------------------------------------------------------------
    async user() {
        const json = await this.request('https://kick.com/api/v1/user') || {};
        return {
            id: json.id || json.user_id,
            username: json.username || json.slug || json.name,
            avatar: json.profilepic || json.profile_pic || json.profile_picture || null
        };
    }

    async campaigns() {
        const json = await this.request('https://web.kick.com/api/v1/drops/campaigns');
        this.dump('campaigns', json);
        return findArray(json).map(parseCampaign).filter(Boolean);
    }

    async progress() {
        const json = await this.request('https://web.kick.com/api/v1/drops/progress');
        this.dump('progress', json);
        const map = new Map();
        for (const raw of findArray(json)) {
            if (!raw || typeof raw !== 'object') continue;
            const campaignId = String(raw.id ?? raw.campaign_id ?? raw.campaign?.id ?? '');
            if (!campaignId) continue;
            const rewards = (Array.isArray(raw.rewards) ? raw.rewards : []).filter(r => r && r.id != null).map(reward => {
                const required = num(reward.required_units ?? reward.required_minutes ?? reward.required);
                let current = num(reward.progress_units ?? reward.current_units ?? reward.watched_minutes);
                if (current == null && reward.progress != null) {
                    const p = num(reward.progress);
                    current = p != null && p <= 1 && required ? p * required : p;
                }
                return {
                    id: String(reward.id),
                    required,
                    current,
                    claimed: Boolean(reward.claimed ?? reward.is_claimed ?? reward.status === 'claimed')
                };
            });
            const campaignUnits = num(raw.progress_units ?? raw.watched_minutes ?? raw.units ?? raw.progress);
            const best = Math.max(0, ...rewards.map(reward => reward.current || 0));
            map.set(campaignId, { minutes: Math.max(campaignUnits || 0, best), rewards });
        }
        return map;
    }

    async claim(campaignId, rewardId) {
        const json = await this.request('https://web.kick.com/api/v1/drops/claim', {
            method: 'POST',
            body: { reward_id: rewardId, campaign_id: campaignId }
        });
        this.dump('claim', json);
        return json;
    }

    async liveInCategory(categoryId) {
        const json = await this.request(`https://web.kick.com/api/v1/livestreams?limit=24&sort=viewer_count_desc&category_id=${encodeURIComponent(categoryId)}`);
        this.dump('livestreams', json);
        return findArray(json).map(item => {
            if (!item || typeof item !== 'object') return null;
            const slug = item.channel?.slug || item.slug || item.channel_slug || item.channel?.username;
            if (!slug) return null;
            return {
                slug,
                displayName: item.channel?.username || item.channel?.user?.username || slug,
                viewers: num(item.viewer_count ?? item.viewers) || 0
            };
        }).filter(Boolean).sort((a, b) => b.viewers - a.viewers);
    }

    async channel(slug) {
        const json = await this.request(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`) || {};
        const live = json.livestream;
        const category = live?.categories?.[0] || live?.category || null;
        return {
            slug: json.slug || slug,
            displayName: json.user?.username || slug,
            live: Boolean(live && (live.is_live ?? true)),
            viewers: num(live?.viewer_count) || 0,
            categoryId: category?.id != null ? String(category.id) : null,
            categoryName: category?.name || null
        };
    }
}

function num(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

function parseCampaign(raw) {
    if (!raw || typeof raw !== 'object' || raw.id == null) return null;
    const category = (raw.category && typeof raw.category === 'object' ? raw.category : null) || (raw.game && typeof raw.game === 'object' ? raw.game : null) || {};
    const status = String(raw.status || 'active').toLowerCase();
    const list = raw.rewards || raw.drops;
    const rewards = (Array.isArray(list) ? list : []).filter(r => r && r.id != null).map(reward => ({
        id: String(reward.id),
        name: reward.name || reward.title || 'Reward',
        image: absolute(reward.image_url || reward.image || reward.thumbnail_url),
        required: num(reward.required_units ?? reward.required_minutes ?? reward.required) || 0
    })).sort((a, b) => a.required - b.required);
    const channels = (Array.isArray(raw.channels) ? raw.channels : []).map(channel => {
        if (!channel || typeof channel !== 'object') return null;
        const slug = channel.slug || channel.user?.username || channel.username;
        return slug ? { login: String(slug).toLowerCase(), displayName: channel.user?.username || channel.username || slug } : null;
    }).filter(Boolean);
    return {
        platform: 'kick',
        id: String(raw.id),
        name: raw.name || raw.title || 'Kick Drops',
        status: status === 'active' || status === 'live' ? 'ACTIVE' : status.toUpperCase(),
        startAt: toTime(raw.starts_at || raw.start_at || raw.startAt),
        endAt: toTime(raw.ends_at || raw.end_at || raw.endAt),
        game: {
            id: category.id != null ? String(category.id) : null,
            name: category.name || 'Kick',
            slug: category.slug || null,
            image: absolute(category.image_url || category.banner?.src || category.icon || raw.image_url)
        },
        linkUrl: raw.connect_url || raw.organization?.url || raw.url || null,
        connected: raw.is_connected ?? raw.connected ?? null,
        channels,
        rewards
    };
}

function absolute(url) {
    if (!url || typeof url !== 'string') return null;
    if (/^https?:\/\//i.test(url)) return url;
    return `https://files.kick.com/${String(url).replace(/^\//, '')}`;
}

module.exports = { KickApi, KickAuthError };
