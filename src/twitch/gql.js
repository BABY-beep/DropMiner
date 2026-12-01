// Twitch GQL client using the Android app client ID (the same one Twitch Drops Miner uses).
// The token comes from Twitch's own device-code login, which the user approves on twitch.tv.
const { randomHex, sleep, RateLimiter } = require('../util');

const CLIENTS = {
    android: {
        id: 'kd1unb4b3q4t58fwlpcbzcbnm76a8fp',
        url: 'https://www.twitch.tv',
        ua: 'Dalvik/2.1.0 (Linux; U; Android 14; SM-S911B Build/UP1A.231005.007) tv.twitch.android.app/31.8.0/3108006'
    },
    tv: {
        id: 'ue6666qo983tsx6so1t0vnawi233wa',
        url: 'https://android.tv.twitch.tv',
        ua: 'Mozilla/5.0 (Linux; Android 7.1; Smart Box C1) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.0.0 Safari/537.36'
    }
};
const CLIENT_ID = CLIENTS.android.id;
const GQL_URL = 'https://gql.twitch.tv/gql';

const OPS = {
    StreamInfo: ['VideoPlayerStreamInfoOverlayChannel', '198492e0857f6aedead9665c81c5a06d67b25b58034649687124083ff288597d'],
    ClaimDrop: ['DropsPage_ClaimDropRewards', 'a455deea71bdc9015b78eb49f4acfbce8baa7ccbedd28e549bb025bd0f751930'],
    Inventory: ['Inventory', '8337eb8541b314040b0edde0c09c5c7a2783ba1960aa9edfbf3bac16d0fec404'],
    CurrentDrop: ['DropCurrentSessionContext', '4d06b702d25d652afb9ef835d2a550031f1cf762b193523a92166f40ea3d142b'],
    Campaigns: ['ViewerDropsDashboard', 'c16bb890cc8ce7647a96ee69cd313d423a378a3dedadf630a1017cde18975feb'],
    CampaignDetails: ['DropCampaignDetails', '039277bf98f3130929262cc7c6efd9c141ca3749cb6dca442fc8ead9a53f77c1'],
    AvailableDrops: ['DropsHighlightService_AvailableDrops', '782dad0f032942260171d2d80a654f88bdd0c5a9dddc392e9bc92218a0f42d20'],
    GameDirectory: ['DirectoryPage_Game', '86bcceb4e8b1a51256ff8eed8bd8aae4acacf80d737efe904f84f3aeadf8cafd'],
    SlugRedirect: ['DirectoryGameRedirect', '1f0300090caceec51f33c5e20647aceff9017f740f223c3c532ba6fa59f6b6cc']
};

function op(key, variables) {
    const [operationName, sha256Hash] = OPS[key];
    return { operationName, variables, extensions: { persistedQuery: { version: 1, sha256Hash } } };
}

class AuthError extends Error { constructor(message) { super(message); this.isAuth = true; } }

class TwitchApi {
    constructor({ token, deviceId, log, client = 'android' }) {
        this.token = token;
        this.client = CLIENTS[client] || CLIENTS.android;
        this.deviceId = deviceId || randomHex(16);
        this.sessionId = randomHex(8);
        this.log = log;
        // At most 45 Twitch requests a minute for this account, never more than one every 120 ms.
        this.limiter = new RateLimiter({ limit: 45, windowMs: 60000, gapMs: 120 });
        this.slowDownLogged = 0;
    }

    headers() {
        return {
            Accept: '*/*',
            'Accept-Language': 'en-US',
            'Client-Id': this.client.id,
            'User-Agent': this.client.ua,
            'X-Device-Id': this.deviceId,
            'Client-Session-Id': this.sessionId,
            Origin: this.client.url,
            Referer: this.client.url,
            Authorization: `OAuth ${this.token}`,
            'Content-Type': 'application/json'
        };
    }

    async validate() {
        if (!this.token) throw new AuthError('Twitch login missing');
        const response = await fetch('https://id.twitch.tv/oauth2/validate', {
            headers: { Authorization: `OAuth ${this.token}` },
            signal: AbortSignal.timeout(15000)
        });
        if (response.status === 401) throw new AuthError('Twitch login expired');
        if (!response.ok) throw new Error(`Twitch login check HTTP ${response.status}`);
        return response.json(); // { client_id, login, user_id, ... }
    }

    /** Runs one operation or a batch (array). Retries network errors and 5xx. */
    async gql(body, attempt = 0) {
        await this.limiter.take();
        let response;
        try {
            response = await fetch(GQL_URL, {
                method: 'POST',
                headers: this.headers(),
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(20000)
            });
        } catch (error) {
            if (attempt < 3) { await sleep(2000 * (attempt + 1)); return this.gql(body, attempt + 1); }
            throw error;
        }
        if (response.status === 401) {
            // Make sure it's really the login and not a passing Twitch error before asking to log in again.
            await this.validate();
            throw new Error('Twitch refused the request (HTTP 401)');
        }
        if (response.status === 429) {
            // Twitch asked us to slow down: hold every request for this account for a while.
            const wait = Math.min(120000, Number(response.headers.get('retry-after')) * 1000 || 30000 * (attempt + 1));
            this.limiter.pause(wait);
            if (Date.now() - this.slowDownLogged > 10 * 60 * 1000) {
                this.slowDownLogged = Date.now();
                this.log?.warn(`Twitch asked DropMiner to slow down, pausing requests for ${Math.round(wait / 1000)}s.`);
            }
            if (attempt < 3) return this.gql(body, attempt + 1);
        }
        if (response.status >= 500 && attempt < 3) {
            await sleep(3000 * (attempt + 1));
            return this.gql(body, attempt + 1);
        }
        if (!response.ok) throw new Error(`Twitch HTTP ${response.status}`);
        let json;
        try {
            json = await response.json();
        } catch {
            throw new Error('Twitch sent an unreadable answer');
        }
        const list = Array.isArray(json) ? json : [json];
        for (const item of list) {
            const errors = item?.errors || [];
            if (errors.some(error => /PersistedQueryNotFound/i.test(error.message))) {
                throw new Error('Twitch changed its API (PersistedQueryNotFound). DropMiner needs an update.');
            }
            if (errors.some(error => /service (timeout|error|unavailable)/i.test(error.message)) && attempt < 3) {
                await sleep(3000 * (attempt + 1));
                return this.gql(body, attempt + 1);
            }
            if (errors.length && this.log) this.log.debug(`GQL ${item?.extensions?.operationName || ''}: ${errors.map(e => e.message).join('; ')}`);
        }
        return json;
    }

    async inventory() {
        const json = await this.gql(op('Inventory', { fetchRewardCampaigns: false }));
        return json?.data?.currentUser?.inventory || { dropCampaignsInProgress: [], gameEventDrops: [] };
    }

    async dashboard() {
        const json = await this.gql(op('Campaigns', { fetchRewardCampaigns: false }));
        if (json?.errors?.length && this.log) this.log.warn(`Drops dashboard: ${json.errors.map(e => e.message).join('; ')}`);
        return json?.data?.currentUser?.dropCampaigns || [];
    }

    /** Returns { campaigns, sample }. sample = the first raw answer, for the log when nothing comes back. */
    async campaignDetails(userId, campaignIds, { retryMissing = false } = {}) {
        const results = new Map();
        const errors = new Set();
        let sample = null;
        const collect = json => {
            for (const item of (Array.isArray(json) ? json : [json])) {
                if (!sample) sample = JSON.stringify(item).slice(0, 400);
                const campaign = item?.data?.user?.dropCampaign;
                if (campaign) results.set(campaign.id, campaign);
                for (const error of item?.errors || []) errors.add(error.message);
            }
        };
        // Batches of 20, like Twitch Drops Miner.
        let failedBatches = 0;
        for (let i = 0; i < campaignIds.length; i += 20) {
            const chunk = campaignIds.slice(i, i + 20);
            try {
                collect(await this.gql(chunk.map(id => op('CampaignDetails', { channelLogin: String(userId), dropID: id }))));
            } catch (error) {
                failedBatches += 1;
                errors.add(error.message);
            }
        }
        // One by one only when a whole batch failed (a missing campaign is simply not available to you).
        if (retryMissing || failedBatches) {
            for (const id of campaignIds.filter(id => !results.has(id)).slice(0, 25)) {
                try {
                    collect(await this.gql(op('CampaignDetails', { channelLogin: String(userId), dropID: id })));
                } catch (error) {
                    errors.add(error.message);
                }
            }
        }
        if (errors.size && this.log) this.log.warn(`Campaign details: ${[...errors].slice(0, 3).join(' | ')}`);
        return { campaigns: [...results.values()], sample };
    }

    async currentDrop(channelId) {
        if (!channelId) return null;
        const json = await this.gql(op('CurrentDrop', { channelID: String(channelId), channelLogin: '' }));
        return json?.data?.currentUser?.dropCurrentSession || null;
    }

    async streamInfo(login) {
        const json = await this.gql(op('StreamInfo', { channel: login }));
        const user = json?.data?.user;
        if (!user) return null;
        const game = user.broadcastSettings?.game || user.stream?.game || null;
        return {
            id: user.id,
            login: user.login || login,
            displayName: user.displayName || login,
            live: Boolean(user.stream),
            viewers: user.stream?.viewersCount || 0,
            gameId: game?.id || null,
            gameName: game?.displayName || game?.name || null
        };
    }

    /** Live status of many channels at once: 20 channels per request instead of 20 requests. */
    async streamInfoMany(logins) {
        const out = new Map();
        for (let i = 0; i < logins.length; i += 20) {
            const chunk = logins.slice(i, i + 20);
            const json = await this.gql(chunk.map(login => op('StreamInfo', { channel: login })));
            (Array.isArray(json) ? json : [json]).forEach((item, k) => {
                const user = item?.data?.user;
                if (!user) return;
                const game = user.broadcastSettings?.game || user.stream?.game || null;
                out.set(chunk[k], {
                    id: user.id,
                    login: user.login || chunk[k],
                    displayName: user.displayName || chunk[k],
                    live: Boolean(user.stream),
                    viewers: user.stream?.viewersCount || 0,
                    gameId: game?.id || null,
                    gameName: game?.displayName || game?.name || null
                });
            });
        }
        return out;
    }

    async dropsEnabled(channelId) {
        const json = await this.gql(op('AvailableDrops', { channelID: String(channelId) }));
        const campaigns = json?.data?.channel?.viewerDropCampaigns;
        return Array.isArray(campaigns) ? campaigns.map(campaign => campaign.id) : [];
    }

    async gameSlug(name) {
        const json = await this.gql(op('SlugRedirect', { name }));
        return json?.data?.game?.slug || null;
    }

    /** Live streams of a game, most viewers first. dropsOnly asks Twitch to list only streams with drops on. */
    async directory(slug, { limit = 30, dropsOnly = true } = {}) {
        const json = await this.gql(op('GameDirectory', {
            limit,
            slug,
            imageWidth: 50,
            includeCostreaming: false,
            options: {
                broadcasterLanguages: [],
                freeformTags: null,
                includeRestricted: ['SUB_ONLY_LIVE'],
                recommendationsContext: { platform: 'web' },
                sort: 'RELEVANCE',
                systemFilters: dropsOnly ? ['DROPS_ENABLED'] : [],
                tags: [],
                requestID: 'JIRA-VXP-2397'
            },
            sortTypeIsRecency: false
        }));
        const edges = json?.data?.game?.streams?.edges || [];
        return edges
            .map(edge => edge?.node)
            .filter(node => node?.broadcaster?.login)
            .map(node => ({
                id: node.broadcaster.id,
                login: node.broadcaster.login,
                displayName: node.broadcaster.displayName || node.broadcaster.login,
                viewers: node.viewersCount || 0
            }))
            .sort((a, b) => b.viewers - a.viewers);
    }

    async claim(dropInstanceId) {
        const json = await this.gql(op('ClaimDrop', { input: { dropInstanceID: dropInstanceId } }));
        const status = json?.data?.claimDropRewards?.status;
        return { ok: status === 'ELIGIBLE_FOR_ALL' || status === 'DROP_INSTANCE_ALREADY_CLAIMED', status, errors: json?.errors };
    }
}

// ---- device-code login -------------------------------------------------------
// Same request Twitch Drops Miner sends: form data plus the client's headers and a device id.
function idHeaders(client, deviceId) {
    return {
        Accept: 'application/json',
        'Accept-Language': 'en-US',
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Client-Id': client.id,
        'User-Agent': client.ua,
        'X-Device-Id': deviceId,
        Origin: client.url,
        Referer: client.url
    };
}

/** Tries the Android client first, then the Smart TV client. Returns the flow with .client set. */
async function startDeviceFlow(deviceId) {
    const errors = [];
    for (const name of ['android', 'tv']) {
        const client = CLIENTS[name];
        try {
            const response = await fetch('https://id.twitch.tv/oauth2/device', {
                method: 'POST',
                headers: idHeaders(client, deviceId),
                body: new URLSearchParams({ client_id: client.id, scopes: '' }),
                signal: AbortSignal.timeout(20000)
            });
            const text = await response.text();
            if (response.ok) {
                const flow = JSON.parse(text);
                if (flow.device_code && flow.user_code) return { ...flow, client: name };
            }
            errors.push(`${name}: HTTP ${response.status} ${text.slice(0, 150)}`);
        } catch (error) {
            errors.push(`${name}: ${error.message}`);
        }
    }
    throw new Error(`Twitch device login failed (${errors.join(' | ')})`);
}

async function pollDeviceFlow(flow, deviceId, isCancelled) {
    const client = CLIENTS[flow.client] || CLIENTS.android;
    const expiresAt = Date.now() + (flow.expires_in || 1800) * 1000;
    const interval = Math.max(2, flow.interval || 5) * 1000;
    while (Date.now() < expiresAt) {
        if (isCancelled()) throw new Error('Login cancelled');
        await sleep(interval);
        if (isCancelled()) throw new Error('Login cancelled');
        const response = await fetch('https://id.twitch.tv/oauth2/token', {
            method: 'POST',
            headers: idHeaders(client, deviceId),
            body: new URLSearchParams({
                client_id: client.id,
                device_code: flow.device_code,
                grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
            }),
            signal: AbortSignal.timeout(20000)
        }).catch(() => null);
        if (!response) continue;
        const json = await response.json().catch(() => ({}));
        if (response.ok && json.access_token) return json.access_token;
        // Stop early when Twitch says the code is dead (otherwise keep waiting for "Authorize").
        if (/expired|denied|invalid/i.test(json.message || '') && !/pending/i.test(json.message || '')) {
            throw new Error(/denied/i.test(json.message) ? 'Login cancelled' : 'The login code expired. Try again.');
        }
    }
    throw new Error('The login code expired. Try again.');
}

module.exports = { TwitchApi, AuthError, startDeviceFlow, pollDeviceFlow, CLIENT_ID, CLIENTS };
