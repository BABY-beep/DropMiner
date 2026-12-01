const { BaseMiner } = require('../miner');
const { KickApi } = require('./api');
const { Store } = require('../store');
const { mapLimit, TTLCache } = require('../util');

const CAMPAIGNS_EVERY = 10 * 60 * 1000;
const PROGRESS_EVERY = 60 * 1000;
const STREAM_CHECK_EVERY = 90 * 1000;

class KickMiner extends BaseMiner {
    constructor(options) {
        super(options);
        this.api = new KickApi({ partition: options.account.partition, log: options.log });
        this.rawCampaigns = [];
        this.progress = new Map();
        this.lastCampaigns = 0;
        this.lastProgress = 0;
        this.channelCache = new TTLCache(2 * 60 * 1000);   // slug -> live info
        this.categoryCache = new TTLCache(3 * 60 * 1000);  // category id -> live streams
    }

    stop() {
        super.stop();
        this.api.close();
    }

    async recheckLogin() {
        const user = await this.api.user();
        return Boolean(user.username);
    }

    /** Runs a refresh; on a non-login error, logs it, schedules a retry and carries on with the last data. */
    async softly(label, fn, onFail) {
        try {
            await fn();
        } catch (error) {
            if (error.isAuth) throw error;
            this.log.warn(`${label} failed (${error.message}), using the last known data.`);
            onFail?.();
        }
    }

    async tick() {
        const now = Date.now();
        if (now - this.lastCampaigns > CAMPAIGNS_EVERY) {
            await this.softly('Kick campaign list', async () => {
                this.rawCampaigns = await this.api.campaigns();
                this.lastCampaigns = now;
                this.lastProgress = 0;
            }, () => { this.lastCampaigns = Date.now() - CAMPAIGNS_EVERY + 3 * 60 * 1000; });
        }
        if (now - this.lastProgress > PROGRESS_EVERY || this.forceProgress) {
            await this.softly('Kick progress', async () => {
                this.progress = await this.api.progress();
                this.lastProgress = now;
                this.forceProgress = false;
                this.state.progressAt = now;
                this.state.progressSource = 'kick';
            }, () => { this.forceProgress = false; });
            this.rebuild();
            await this.claimFinished();
        }

        const campaign = await this.chooseCampaign();
        if (!campaign) return;
        if (now - this.current.lastStreamCheck > STREAM_CHECK_EVERY) {
            await this.checkStream(campaign);
            if (!this.current) { setTimeout(() => this.wake(), 3000); return; }
        }

        // Only judge the stream on progress Kick actually sent recently (not on the last known data).
        this.trackProgress(this.progress.get(campaign.id)?.minutes ?? null, Date.now() - this.lastProgress < 3 * 60 * 1000);
        if (!this.current) { setTimeout(() => this.wake(), 3000); return; }
        this.publishMining(campaign);
    }

    rebuild() {
        this.campaigns = this.rawCampaigns.map(raw => {
            const progress = this.progress.get(raw.id);
            const rewards = raw.rewards.map(reward => {
                const own = progress?.rewards?.find(r => r.id === reward.id);
                const current = own?.current ?? progress?.minutes ?? 0;
                return { ...reward, required: reward.required || own?.required || 0, current, claimed: Boolean(own?.claimed) };
            });
            const campaign = { ...raw, rewards };
            campaign.linkGuess = typeof raw.connected === 'boolean'
                ? { state: raw.connected ? 'yes' : 'no', via: 'kick' }
                : raw.linkUrl ? { state: 'unknown' } : { state: 'yes', via: 'none-needed' };
            return campaign;
        });
        this.emit('campaigns', this.campaigns);
    }

    /** Asks Kick for the real watch minutes (every 60s while mining). */
    async liveProgress() {
        if (!this.current || Date.now() - this.lastProgress < PROGRESS_EVERY - 5000) return;
        this.progress = await this.api.progress();
        this.lastProgress = Date.now();
        this.state.progressAt = Date.now();
        this.state.progressSource = 'kick';
        this.rebuild();
        await this.claimFinished();
        this.trackProgress(this.progress.get(this.current?.campaignId)?.minutes ?? null);
    }

    /** Kick has no public claim history, so show the claimed rewards of the campaigns it can see. */
    claimedHistory() {
        return this.campaigns.flatMap(c => c.rewards.filter(r => r.claimed).map(r => ({
            id: r.id, name: r.name, image: r.image, game: c.game?.name, at: null, count: 1
        })));
    }

    platformMinutesLeft(campaign) {
        // Kick counts one watch-time total per campaign; the last pending reward needs the most.
        const pending = this.pendingRewards(campaign);
        if (!pending.length) return 0;
        const watched = this.progress.get(campaign.id)?.minutes || 0;
        return Math.max(0, Math.max(...pending.map(r => r.required)) - watched);
    }

    async platformClaim(campaign, reward) {
        const json = await this.api.claim(campaign.id, reward.id);
        const text = JSON.stringify(json || {});
        const failed = json && (json.success === false || json.error || /not.?(linked|connected)/i.test(text));
        return failed ? { ok: false, detail: json.message || json.error || text.slice(0, 160) } : { ok: true };
    }

    onClaimed() { this.forceProgress = true; }

    categoryMatches(campaign, info) {
        if (campaign.game?.id && info.categoryId) return String(campaign.game.id) === String(info.categoryId);
        return Store.gameKey(info.categoryName) === Store.gameKey(campaign.game?.name);
    }

    streamMatchesGame(campaign, stream) {
        return this.categoryMatches(campaign, { categoryId: stream.gameId, categoryName: stream.gameName });
    }

    /** Listed channels (cached, at most 15 looked up per plan) + the top streams of each game. */
    async gatherStreams(values) {
        const found = new Map();
        const slugs = [];
        for (const v of [...values].sort((a, b) => b.weight * b.value - a.weight * a.value)) {
            for (const ch of v.c.channels || []) {
                const slug = String(ch.login).toLowerCase();
                if (slugs.length >= 15) break;
                if (!slugs.includes(slug) && !this.isBad(slug)) slugs.push(slug);
            }
        }
        const infos = await mapLimit(slugs, 3, slug => this.channelCache.wrap(slug, () => this.api.channel(slug)));
        infos.forEach((info, i) => {
            if (info?.live) found.set(slugs[i], { login: slugs[i], displayName: info.displayName, viewers: info.viewers, gameId: info.categoryId, gameName: info.categoryName, live: true });
        });
        const anyGames = new Map();
        for (const v of values) if (!v.listed && v.c.game?.id) anyGames.set(String(v.c.game.id), v.c);
        for (const [id, campaign] of anyGames) {
            const streams = await this.categoryCache.wrap(id, () => this.api.liveInCategory(id)).catch(error => {
                this.log.debug(`Kick livestream list: ${error.message}`);
                return [];
            });
            for (const st of streams.slice(0, 8)) {
                const slug = String(st.slug).toLowerCase();
                if (!this.isBad(slug) && !found.has(slug)) found.set(slug, { login: slug, displayName: st.displayName, viewers: st.viewers, gameId: id, gameName: campaign.game?.name, live: true });
            }
        }
        return [...found.values()];
    }

    async stillLive(slug) {
        const info = await this.api.channel(slug);
        return info ? Boolean(info.live) : null;
    }

    async checkStream(campaign) {
        this.current.lastStreamCheck = Date.now();
        const info = await this.api.channel(this.current.channel.login).catch(() => null);
        if (!info) return;
        if (!info.live || (info.categoryId || info.categoryName) && !this.categoryMatches(campaign, info)) {
            this.log.info(`${this.current.channel.login} went offline or changed category, looking for another live channel.`);
            this.markBad(this.current.channel.login, 10 * 60 * 1000);
            this.current = null;
        }
    }
}

module.exports = { KickMiner };
