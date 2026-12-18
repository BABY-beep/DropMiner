const { BaseMiner } = require('../miner');
const { TwitchApi } = require('./gql');
const { toTime, mapLimit, TTLCache } = require('../util');
const { Store } = require('../store');
const { readTwitchConnections, matchConnection } = require('./connections');
const { isRepeatable } = require('../rewards');

const CONNECTIONS_EVERY = 30 * 60 * 1000;

const INVENTORY_EVERY = 5 * 60 * 1000;
const DETAILS_EVERY = 15 * 60 * 1000;
const STREAM_CHECK_EVERY = 90 * 1000;

class TwitchMiner extends BaseMiner {
    constructor(options) {
        super(options);
        this.api = new TwitchApi({
            token: options.store.decrypt(options.account.tokenEnc),
            deviceId: options.account.deviceId,
            client: options.account.client || 'android',
            log: options.log
        });
        this.details = new Map();   // campaignId -> details
        this.lastDetails = 0;
        this.lastInventory = 0;
        this.inventory = null;
        this.slugs = new Map();
        this.live = new Map();      // dropId -> latest minutes reported by Twitch's live session
        // Answers reused for a while so planning never floods Twitch with the same questions.
        this.streamCache = new TTLCache(2 * 60 * 1000);   // login -> live info
        this.directoryCache = new TTLCache(3 * 60 * 1000); // game -> drops streams
        this.dropsCache = new TTLCache(10 * 60 * 1000);    // channel id -> campaign ids active on it
    }

    async recheckLogin() {
        await this.api.validate();
        this.validated = false;
        return true;
    }

    async tick() {
        if (!this.validated) {
            const info = await this.api.validate();
            this.validated = true;
            this.account.userId = this.account.userId || info.user_id;
        }
        const now = Date.now();
        // A failing Twitch list must not stop the stream that's already earning: keep the last data and retry later.
        if (now - this.lastDetails > DETAILS_EVERY || this.forceDetails) await this.softly('Campaign list', () => this.refreshDetails(), () => { this.lastDetails = Date.now() - DETAILS_EVERY + 5 * 60 * 1000; this.forceDetails = false; });
        if (now - this.lastInventory > INVENTORY_EVERY || this.forceInventory) await this.softly('Inventory', () => this.refreshInventory(), () => { this.lastInventory = Date.now() - INVENTORY_EVERY + 2 * 60 * 1000; this.forceInventory = false; });
        await this.claimFinished();
        this.maybeReadConnections();

        const campaign = await this.chooseCampaign();
        if (!campaign) return;
        if (now - this.current.lastStreamCheck > STREAM_CHECK_EVERY) {
            await this.checkStream(campaign);
            if (!this.current) { this.wakeSoon(); return; }
        }

        await this.liveProgress();
        if (this.forceInventory) {
            await this.softly('Inventory', () => this.refreshInventory(), () => { this.forceInventory = false; });
            await this.claimFinished();
        }
        if (!this.current) { this.wakeSoon(); return; }
        this.publishMining(this.campaigns.find(c => c.id === campaign.id) || campaign);
    }

    wakeSoon() { setTimeout(() => this.wake(), 3000); }

    /** Runs a refresh; on a non-login error, logs it, runs onFail (to schedule a retry) and carries on. */
    async softly(label, fn, onFail) {
        try {
            await fn();
        } catch (error) {
            if (error.isAuth) throw error;
            this.log.warn(`${label} failed (${error.message}), using the last known data.`);
            onFail?.();
        }
    }

    /** Reads twitch.tv/settings/connections in the background (every 30 min) to know which game accounts are linked. */
    maybeReadConnections() {
        const now = Date.now();
        if (this.readingConnections) return;
        if (this.connections && now - this.connections.at < CONNECTIONS_EVERY) return;
        const retry = Math.min(60, 5 * 2 ** Math.max(0, (this.connectionsFails || 0) - 1)) * 60 * 1000;
        if (now - (this.lastConnectionsTry || 0) < retry) return;
        this.lastConnectionsTry = now;
        this.readingConnections = true;
        readTwitchConnections(this.account.partition)
            .then(result => {
                this.connectionsFails = result.ok ? 0 : (this.connectionsFails || 0) + 1;
                if (result.ok) {
                    this.connections = { linked: result.linked, notLinked: result.notLinked, at: Date.now() };
                    const key = [...result.linked].sort().join('|');
                    const line = `Linked on Twitch: ${result.linked.join(', ') || 'nothing'}.`;
                    if (key !== this.loggedLinked) this.log.info(line); else this.log.debug(line);
                    this.loggedLinked = key;
                    this.setState({ connections: this.connections });
                    if (this.inventory) this.rebuild();
                } else if (result.loggedOut) {
                    this.log.warn('Could not read Twitch connections: the hidden browser is logged out of twitch.tv (use Log in again on the Accounts page).');
                } else {
                    // Full details once per session (that's what's needed to fix it); afterwards only in Details.
                    const d = result.diag;
                    const seen = d ? ` The page showed "${d.title}" at ${d.path} with ${d.buttons} buttons: ${d.texts.join(' | ') || 'none'}.` : ` The page did not answer${result.error ? ` (${result.error})` : ''}.`;
                    if (this.connectionsFails === 1) this.log.warn(`Could not read the Twitch connections page.${seen} Link labels may say "Checking" for now; mining is not affected.`);
                    else this.log.debug(`Twitch connections page still unreadable.${seen}`);
                }
            })
            .catch(error => this.log.warn(`Twitch connections: ${error.message}`))
            .finally(() => { this.readingConnections = false; });
    }

    /** Link status for display: Twitch's own answer first, then the connections page. */
    linkGuess(campaign) {
        if (typeof campaign.connected === 'boolean') return { state: campaign.connected ? 'yes' : 'no', via: 'twitch' };
        if (!campaign.linkUrl) return { state: 'yes', via: 'none-needed' };
        if (!this.connections) return { state: 'unknown' };
        const match = matchConnection(campaign, this.connections.linked);
        return match ? { state: 'yes', via: match } : { state: 'no', via: 'connections' };
    }

    /** Asks Twitch for the real minutes on the drop being earned right now (every 30s). */
    async liveProgress() {
        if (!this.current) return;
        let session;
        try {
            session = await this.api.currentDrop(this.current.channel.id);
        } catch {
            return; // no answer (internet, Twitch down): says nothing about the stream, try again next time
        }
        this.state.progressAt = Date.now();
        if (session?.dropID) {
            const minutes = session.currentMinutesWatched || 0;
            const known = this.live.get(session.dropID) || 0;
            this.live.set(session.dropID, Math.max(known, minutes));
            this.applyLive();
            const reward = this.campaigns.flatMap(c => c.rewards).find(r => r.id === session.dropID);
            if (reward && session.requiredMinutesWatched) reward.required = session.requiredMinutesWatched;
            if (reward && reward.current >= reward.required && !reward.claimed) this.forceInventory = true;
            this.state.progressSource = 'twitch';
            this.trackProgress(minutes);
        } else {
            this.trackProgress(null);
        }
    }

    /** Inventory can lag behind the live session, so never show a lower number than Twitch already reported. */
    applyLive() {
        for (const campaign of this.campaigns) {
            for (const reward of campaign.rewards) {
                if (reward.claimed) { this.live.delete(reward.id); continue; }
                const live = this.live.get(reward.id);
                if (live != null) reward.current = Math.max(reward.current || 0, live);
            }
        }
    }

    platformMinutesLeft(campaign) {
        // All drops of a Twitch campaign count up at the same time, so the longest one decides.
        return Math.max(0, ...this.pendingRewards(campaign).map(r => r.required - (r.current || 0)));
    }

    // ---- data ---------------------------------------------------------------------
    async refreshDetails() {
        const dashboard = await this.api.dashboard();
        const active = dashboard.filter(c => c.status === 'ACTIVE' || c.status === 'UPCOMING');
        this.dashboard = active;
        // Details for the drops page plus the public-feed campaigns of the games you mine or follow.
        const wanted = new Set(this.store.data.games.filter(g => g.mine || g.notify).map(g => g.key));
        const feedIds = (this.feedCampaigns || []).filter(c => wanted.has(Store.gameKey(c.game?.name))).map(c => c.id);
        const ids = [...new Set([...active.map(c => c.id), ...feedIds])];
        const result = await this.api.campaignDetails(this.account.userId, ids, { retryMissing: false });
        this.details = new Map(result.campaigns.map(d => [d.id, d]));
        this.lastDetails = Date.now();
        this.forceDetails = false;
        this.forceInventory = true;
        const summary = `Twitch: drops page has ${dashboard.length} campaigns (${active.length} active); details loaded for ${result.campaigns.length} of ${ids.length}.`;
        if (summary !== this.loggedSummary) this.log.info(summary); else this.log.debug(summary);
        this.loggedSummary = summary;
        if (ids.length && !result.campaigns.length && result.sample && !this.loggedDetailsSample) {
            this.loggedDetailsSample = true;
            this.log.info('Twitch doesn\'t share campaign details for this account, so DropMiner uses the public drops list instead (this is fine).');
            this.log.debug(`First details answer: ${result.sample}`);
        }
    }

    async refreshInventory() {
        this.inventory = await this.api.inventory();
        this.lastInventory = Date.now();
        this.forceInventory = false;
        this.rebuild();
    }

    /** benefitId -> campaigns (with their time window) that give that reward. */
    buildBenefitWindows(inProgress) {
        const windows = new Map();
        const add = (campaignId, start, end, ids) => {
            for (const id of ids) {
                if (!id) continue;
                if (!windows.has(id)) windows.set(id, []);
                const list = windows.get(id);
                if (!list.some(w => w.id === campaignId)) list.push({ id: campaignId, start: start || 0, end: end || Infinity });
            }
        };
        const fromRaw = c => add(c.id, toTime(c.startAt), toTime(c.endAt), (c.timeBasedDrops || []).flatMap(d => (d.benefitEdges || []).map(e => e.benefit?.id)));
        for (const c of this.details.values()) fromRaw(c);
        for (const c of inProgress.values()) fromRaw(c);
        for (const c of this.feedCampaigns || []) add(c.id, c.startAt, c.endAt, c.rewards.flatMap(r => r.benefitIds || []));
        this.benefitWindows = windows;
    }

    rebuild() {
        const inProgress = new Map((this.inventory?.dropCampaignsInProgress || []).map(c => [c.id, c]));
        const awarded = new Map((this.inventory?.gameEventDrops || []).map(b => [b.id, toTime(b.lastAwardedAt)]));
        this.buildBenefitWindows(inProgress);
        // Every campaign on the drops page shows up, even if its details didn't load (rewards fill in later).
        const ids = new Set([...(this.dashboard || []).map(c => c.id), ...this.details.keys(), ...inProgress.keys()]);
        const campaigns = [];
        for (const id of ids) {
            const base = this.details.get(id) || {};
            const progress = inProgress.get(id) || {};
            const dash = (this.dashboard || []).find(c => c.id === id) || {};
            const merged = { ...dash, ...base, ...progress };
            merged.game = { ...(dash.game || {}), ...(base.game || {}), ...(progress.game || {}) };
            merged.self = { ...(dash.self || {}), ...(base.self || {}), ...(progress.self || {}) };
            const progressDrops = new Map((progress.timeBasedDrops || []).map(d => [d.id, d]));
            const drops = (base.timeBasedDrops?.length ? base.timeBasedDrops : progress.timeBasedDrops) || [];
            campaigns.push(this.normalize(merged, drops.map(d => ({ ...d, self: progressDrops.get(d.id)?.self || d.self })), awarded));
        }
        // Campaigns from the public feed that the account data didn't include (details not loaded yet).
        for (const feedCampaign of this.feedCampaigns || []) {
            if (ids.has(feedCampaign.id)) continue;
            campaigns.push({
                ...feedCampaign,
                connected: this.connectedFor(feedCampaign.game, null, feedCampaign.linkUrl),
                rewards: feedCampaign.rewards.map(r => {
                    const shared = (r.benefitIds || []).some(id => feedCampaign.rewards.filter(o => (o.benefitIds || []).includes(id)).length > 1);
                    return { ...r, ...this.claimStatus(r, feedCampaign, awarded, false, shared) };
                })
            });
        }
        for (const campaign of campaigns) campaign.linkGuess = this.linkGuess(campaign);
        this.campaigns = campaigns;
        this.applyLive();
        this.emit('campaigns', campaigns);
    }

    /**
     * claimed: earned in THIS campaign. owned: a one-time cosmetic (skin, spray, emote...) you already got
     * from another campaign. Both count as done, so the miner doesn't watch for them.
     * Repeatable rewards (loot boxes, chests, boosts...) are never blocked by other campaigns.
     */
    claimStatus(reward, campaign, awarded, isClaimed, sharedInCampaign = false) {
        const done = { claimed: true, owned: false, claimedAt: null };
        if (isClaimed) return done;
        const local = this.store.data.claimedDrops?.[`${this.account.id}:${campaign.id}:${reward.id}`];
        if (local) return { ...done, claimedAt: local };
        const ids = (reward.benefitIds || []).filter(Boolean);
        const notDone = { claimed: false, owned: false, claimedAt: null };
        // Several drops in this campaign give the very same reward (5 x "100 Comp Points" for 4h, 6h, 8h...).
        // Your inventory can't say which of them you already got, so only Twitch's own per-drop flag counts.
        if (sharedInCampaign) return notDone;
        if (!ids.length || !ids.every(id => awarded.has(id))) return notDone;
        const at = Math.max(...ids.map(id => awarded.get(id) || 0)) || null;

        if (!isRepeatable(reward.name)) {
            // One-time cosmetic: already in your inventory, from this campaign or an older one.
            const here = at && at >= (campaign.startAt || 0);
            return { claimed: true, owned: !here, claimedAt: at };
        }
        // Repeatable: Twitch only tells us when you LAST got it, not from which campaign.
        // Count it only when this campaign is the only one that could have given it at that time.
        if (!at || at < (campaign.startAt || 0)) return notDone;
        const sources = ids.flatMap(id => (this.benefitWindows?.get(id) || []).filter(w => w.start <= at && at <= w.end));
        const unique = new Set(sources.map(w => w.id));
        return unique.size === 1 && unique.has(campaign.id) ? { ...done, claimedAt: at } : notDone;
    }

    /** Games whose account is linked, from Twitch's inventory (each claimed reward says if its game is linked). */
    linkedGames() {
        const map = new Map();
        for (const b of this.inventory?.gameEventDrops || []) {
            const linked = b.isConnected ?? b.isAccountConnected;
            if (typeof linked !== 'boolean') continue;
            for (const key of [b.game?.id, b.game?.displayName, b.game?.name].filter(Boolean)) {
                const k = String(key).toLowerCase();
                map.set(k, map.get(k) === true || linked);
            }
        }
        for (const c of this.inventory?.dropCampaignsInProgress || []) {
            const linked = c.self?.isAccountConnected;
            if (typeof linked !== 'boolean') continue;
            for (const key of [c.game?.id, c.game?.displayName, c.game?.name].filter(Boolean)) map.set(String(key).toLowerCase(), linked);
        }
        return map;
    }

    connectedFor(game, own, linkUrl) {
        if (typeof own === 'boolean') return own;
        const linked = this.linkedGames();
        for (const key of [game?.id, game?.displayName, game?.name].filter(Boolean)) {
            const value = linked.get(String(key).toLowerCase());
            if (typeof value === 'boolean') return value;
        }
        return linkUrl ? null : true; // no link URL = no linking needed
    }

    /** Every reward this account has ever received from Twitch drops (Twitch's inventory "claimed" list). */
    claimedHistory() {
        return (this.inventory?.gameEventDrops || []).map(b => ({
            id: b.id,
            name: b.name || b.benefit?.name || 'Reward',
            image: b.imageURL || b.imageAssetURL || b.benefit?.imageAssetURL || null,
            game: b.game?.displayName || b.game?.name || null,
            gameId: b.game?.id || null,
            at: toTime(b.lastAwardedAt),
            count: b.totalCount || 1
        })).sort((a, b) => (b.at || 0) - (a.at || 0));
    }

    normalize(c, drops, awarded) {
        const start = toTime(c.startAt);
        const allow = c.allow;
        const channels = allow && allow.isEnabled !== false && Array.isArray(allow.channels)
            ? allow.channels.map(ch => ({ id: ch.id, login: String(ch.name || ch.login || '').toLowerCase(), displayName: ch.displayName || ch.name })).filter(ch => ch.login)
            : [];
        // How many drops in this campaign give each reward.
        const benefitUses = new Map();
        for (const d of drops) for (const id of new Set((d.benefitEdges || []).map(e => e.benefit?.id).filter(Boolean))) benefitUses.set(id, (benefitUses.get(id) || 0) + 1);
        return {
            platform: 'twitch',
            id: c.id,
            name: c.name,
            status: c.status,
            startAt: start,
            endAt: toTime(c.endAt),
            game: {
                id: c.game?.id,
                name: c.game?.displayName || c.game?.name || 'Twitch',
                slug: c.game?.slug || null,
                image: (c.game?.boxArtURL || '').replace(/\{width\}x\{height\}|-\d+x\d+\./, m => m.startsWith('{') ? '144x192' : '-144x192.') || null
            },
            linkUrl: c.accountLinkURL || null,
            owner: c.owner?.name || null,
            connected: this.connectedFor(c.game, c.self?.isAccountConnected, c.accountLinkURL),
            channels,
            rewards: drops.map(d => {
                const benefits = (d.benefitEdges || []).map(e => e.benefit).filter(Boolean);
                const name = benefits.map(b => b.name).filter(Boolean).join(', ') || d.name;
                const shared = benefits.some(b => (benefitUses.get(b.id) || 0) > 1);
                const status = this.claimStatus({ id: d.id, name, benefitIds: benefits.map(b => b.id) }, { id: c.id, startAt: start }, awarded, d.self?.isClaimed, shared);
                return {
                    id: d.id,
                    name,
                    image: benefits[0]?.imageAssetURL || null,
                    benefitIds: benefits.map(b => b.id),
                    required: d.requiredMinutesWatched || 0,
                    current: d.self?.currentMinutesWatched || 0,
                    ...status,
                    instanceId: d.self?.dropInstanceID || null,
                    startAt: toTime(d.startAt),
                    endAt: toTime(d.endAt)
                };
            }).sort((a, b) => a.required - b.required)
        };
    }

    async platformClaim(campaign, reward) {
        const instanceId = reward.instanceId || `${this.account.userId}#${campaign.id}#${reward.id}`;
        const result = await this.api.claim(instanceId);
        return { ok: result.ok, detail: [result.status, ...(result.errors || []).map(e => e.message)].filter(Boolean).join(' ') };
    }

    onClaimed() { this.forceInventory = true; }

    // ---- channels ---------------------------------------------------------------
    gameMatches(campaign, info) {
        if (!info?.gameName && !info?.gameId) return false;
        if (campaign.game?.id && info.gameId) return String(campaign.game.id) === String(info.gameId);
        return Store.gameKey(info.gameName) === Store.gameKey(campaign.game?.name);
    }

    streamMatchesGame(campaign, stream) { return this.gameMatches(campaign, stream); }

    /** Live status for many channels, from the cache when fresh, the rest in batched requests. */
    async liveInfo(logins) {
        const out = new Map();
        const missing = [];
        for (const login of logins) {
            const hit = this.streamCache.get(login);
            if (hit !== undefined) { if (hit) out.set(login, hit); } else missing.push(login);
        }
        if (missing.length) {
            const fetched = await this.api.streamInfoMany(missing);
            for (const login of missing) {
                const info = fetched.get(login) || null;
                this.streamCache.set(login, info, info ? undefined : 10 * 60 * 1000);
                if (info) out.set(login, info);
            }
        }
        return out;
    }

    /** Top streams of a game with drops on (Twitch's filter first, channel-by-channel check as a fallback). */
    async streamsForGame(campaign) {
        const name = campaign.game?.name;
        const key = this.gameKeyOf(campaign);
        return this.directoryCache.wrap(key, async () => {
            let slug = campaign.game?.slug || this.slugs.get(name);
            if (!slug && name) {
                slug = await this.api.gameSlug(name).catch(() => null);
                if (slug) this.slugs.set(name, slug);
            }
            if (!slug) return [];
            let streams = await this.api.directory(slug, { limit: 12 });
            if (!streams.length) {
                // Twitch's "drops on" filter sometimes returns nothing: list everyone and ask each channel.
                const all = (await this.api.directory(slug, { limit: 12, dropsOnly: false }).catch(() => [])).slice(0, 8);
                const drops = await mapLimit(all, 3, st => this.dropsCache.wrap(String(st.id), () => this.api.dropsEnabled(st.id)));
                streams = all.filter((st, i) => Array.isArray(drops[i]) && drops[i].length);
            }
            return streams.map(st => ({ ...st, live: true, gameId: campaign.game?.id || null, gameName: name }));
        });
    }

    /** Every live stream worth considering for these campaigns (listed channels + top drops streams). */
    async gatherStreams(values) {
        const logins = [];
        for (const v of [...values].sort((a, b) => b.weight * b.value - a.weight * a.value)) {
            for (const ch of v.c.channels || []) {
                const login = String(ch.login).toLowerCase();
                if (logins.length >= 60) break;
                if (!logins.includes(login) && !this.isBad(login)) logins.push(login);
            }
        }
        const found = new Map();
        if (logins.length) {
            for (const [login, info] of await this.liveInfo(logins)) if (info.live) found.set(login, { ...info, login });
        }
        const anyGames = new Map();
        for (const v of values) if (!v.listed) anyGames.set(this.gameKeyOf(v.c), v.c);
        for (const campaign of anyGames.values()) {
            const streams = await this.streamsForGame(campaign).catch(error => {
                this.log.debug(`Stream list for ${campaign.game?.name}: ${error.message}`);
                return [];
            });
            for (const st of streams.slice(0, 8)) {
                const login = String(st.login).toLowerCase();
                if (!this.isBad(login) && !found.has(login)) found.set(login, { ...st, login });
            }
        }
        return [...found.values()];
    }

    /** Asks Twitch which campaigns these streams really count for (cached for 10 minutes). */
    async refineStreams(streams) {
        await mapLimit(streams.filter(st => st.id), 3, async st => {
            const ids = await this.dropsCache.wrap(String(st.id), () => this.api.dropsEnabled(st.id));
            if (Array.isArray(ids) && ids.length) st.exact = new Set(ids.map(String));
        });
    }

    knownExact(channel) {
        const ids = channel?.id ? this.dropsCache.get(String(channel.id)) : undefined;
        return Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null;
    }

    async stillLive(login) {
        const info = await this.api.streamInfo(login);
        return info ? Boolean(info.live) : null;
    }

    async checkStream(campaign) {
        this.current.lastStreamCheck = Date.now();
        const info = await this.api.streamInfo(this.current.channel.login).catch(() => null);
        if (!info) return;
        if (!info.live || !this.gameMatches(campaign, info)) {
            this.log.info(`${this.current.channel.login} ${info.live ? 'changed game' : 'went offline'}, looking for another live channel.`);
            this.markBad(this.current.channel.login, 10 * 60 * 1000);
            this.current = null;
        } else {
            this.current.channel.viewers = info.viewers;
        }
    }
}

module.exports = { TwitchMiner };
