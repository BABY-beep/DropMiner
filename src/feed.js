// Public list of ALL active Twitch drop campaigns (same feed the Drop Notifier Discord bot uses).
// Used so Live Drops shows every campaign on Twitch, not only the ones the account has started.
// The feed allows one request per 5 minutes per IP without a key, so we ask every 10 minutes.
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { toTime } = require('./util');

const FEED_URL = 'https://twitch-drops-api.sunkwi.com/v2/drops';
const REFRESH_MS = 10 * 60 * 1000;
// If the Drop Notifier bot runs on this PC (DropMiner sits inside its folder), reuse its copy of the
// feed instead of asking again: the feed's rate limit is per IP, so this keeps both apps working.
const BOT_CACHES = [
    path.join(__dirname, '..', '..', '.drops-cache.json'),
    path.join(process.cwd(), '..', '.drops-cache.json')
];

class TwitchFeed {
    constructor({ log, onChange }) {
        this.log = log;
        this.onChange = onChange;
        this.campaigns = [];
        this.nextFetch = 0;
        this.cacheFile = path.join(app.getPath('userData'), 'twitch-feed-cache.json');
        try {
            const saved = JSON.parse(fs.readFileSync(this.cacheFile, 'utf-8'));
            this.campaigns = (saved.campaigns || []).filter(c => !c.endAt || c.endAt > Date.now());
            this.nextFetch = Math.max(0, (saved.fetchedAt || 0) + 5 * 60 * 1000);
        } catch {
            // no cache yet
        }
    }

    start() {
        this.timer = setInterval(() => this.refresh(), 60 * 1000);
        this.refresh();
    }

    stop() { clearInterval(this.timer); }

    readBotCache() {
        for (const file of BOT_CACHES) {
            try {
                const stat = fs.statSync(file);
                if (Date.now() - stat.mtimeMs > 20 * 60 * 1000 || stat.mtimeMs <= (this.botMtime || 0)) continue;
                const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
                if (!Array.isArray(saved.campaigns)) continue;
                this.botMtime = stat.mtimeMs;
                this.campaigns = parse(saved.campaigns);
                this.nextFetch = Date.now() + REFRESH_MS;
                this.log.info(`Twitch drops feed (from the Discord bot's cache): ${this.campaigns.length} active campaigns.`);
                this.onChange?.(this.campaigns);
                return true;
            } catch {
                // not there
            }
        }
        return false;
    }

    async refresh() {
        // Drop campaigns that ended while the feed couldn't be reached.
        const live = this.campaigns.filter(c => !c.endAt || c.endAt > Date.now());
        if (live.length !== this.campaigns.length) { this.campaigns = live; this.onChange?.(this.campaigns); }
        if (this.readBotCache()) return;
        if (Date.now() < this.nextFetch || this.busy) return;
        this.busy = true;
        try {
            const response = await fetch(FEED_URL, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
            const retry = Number(response.headers.get('retry-after')) || 0;
            if (!response.ok) {
                this.nextFetch = Date.now() + Math.max(REFRESH_MS, retry * 1000 + 5000);
                this.log.warn(`Twitch drops feed HTTP ${response.status}; trying again later.`);
                return;
            }
            const json = await response.json();
            const raw = Array.isArray(json) ? json : (Array.isArray(json?.data) ? json.data : []);
            const parsed = parse(raw);
            if (!parsed.length && this.campaigns.length > 5) {
                // An empty answer is almost always a hiccup on their side: keep the list we have.
                this.nextFetch = Date.now() + 5 * 60 * 1000;
                this.log.warn('Twitch drops feed came back empty; keeping the last list.');
                return;
            }
            this.campaigns = parsed;
            this.nextFetch = Date.now() + REFRESH_MS;
            fs.promises.writeFile(this.cacheFile, JSON.stringify({ fetchedAt: Date.now(), campaigns: this.campaigns })).catch(() => {});
            // Only worth an info line when the number changes (it refreshes every ~11 minutes).
            const line = `Twitch drops feed: ${this.campaigns.length} active campaigns.`;
            if (this.campaigns.length !== this.loggedCount) this.log.info(line); else this.log.debug(line);
            this.loggedCount = this.campaigns.length;
            this.onChange?.(this.campaigns);
        } catch (error) {
            this.nextFetch = Date.now() + 5 * 60 * 1000;
            this.log.warn(`Twitch drops feed failed: ${error.message}`);
        } finally {
            this.busy = false;
        }
    }
}

function parse(raw) {
    const now = Date.now();
    const out = new Map();
    for (const campaign of raw) {
        try {
            parseOne(campaign, now, out);
        } catch {
            // one strange entry must not hide all the others
        }
    }
    return [...out.values()];
}

function parseOne(campaign, now, out) {
        if (!campaign || typeof campaign !== 'object') return;
        const game = campaign.game || {};
        const gameName = game.displayName || game.name || campaign.gameDisplayName;
        const entries = Array.isArray(campaign.rewards) && campaign.rewards.some(e => e && (e.timeBasedDrops || e.status))
            ? campaign.rewards : [campaign];
        for (const entry of entries) {
            if (!entry || typeof entry !== 'object') continue;
            const status = entry.status || campaign.status;
            const startAt = toTime(entry.startAt || campaign.startAt);
            const endAt = toTime(entry.endAt || campaign.endAt);
            const id = entry.id || campaign.id;
            const name = entry.game?.displayName || entry.game?.name || gameName;
            if (status !== 'ACTIVE' || !id || !name || (endAt && endAt <= now) || (startAt && startAt > now)) continue;
            const drops = entry.timeBasedDrops || campaign.timeBasedDrops || [];
            const allow = entry.allow || campaign.allow;
            const channels = allow && allow.isEnabled !== false && Array.isArray(allow.channels)
                ? allow.channels.map(ch => ({ id: ch.id, login: String(ch.name || ch.login || '').toLowerCase(), displayName: ch.displayName || ch.name })).filter(ch => ch.login)
                : [];
            const boxArt = (campaign.gameBoxArtURL || game.boxArtURL || entry.game?.boxArtURL || '')
                .replace(/\{width\}x\{height\}|-\d+x\d+\./, m => (m.startsWith('{') ? '144x192' : '-144x192.'));
            out.set(id, {
                platform: 'twitch',
                source: 'feed',
                id,
                name: entry.name || campaign.name || 'Twitch Drops',
                status: 'ACTIVE',
                startAt,
                endAt,
                game: {
                    id: entry.game?.id || game.id || null,
                    name,
                    slug: entry.game?.slug || game.slug || null,
                    image: boxArt || null
                },
                linkUrl: /^https:\/\//i.test(entry.accountLinkURL || '') ? entry.accountLinkURL : null,
                owner: entry.owner?.name || campaign.owner?.name || null,
                connected: null,
                channels,
                rewards: (Array.isArray(drops) ? drops : []).filter(drop => drop && drop.id).map(drop => {
                    const benefits = (drop.benefitEdges || []).map(edge => edge.benefit).filter(Boolean);
                    return {
                        id: drop.id,
                        name: benefits.map(b => b.name).filter(Boolean).join(', ') || drop.name || 'Reward',
                        image: benefits[0]?.imageAssetURL || null,
                        benefitIds: benefits.map(b => b.id).filter(Boolean),
                        required: drop.requiredMinutesWatched || 0,
                        current: 0,
                        claimed: false,
                        startAt: toTime(drop.startAt),
                        endAt: toTime(drop.endAt)
                    };
                }).sort((a, b) => a.required - b.required)
            });
        }
}

module.exports = { TwitchFeed };
