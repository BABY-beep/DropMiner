// Shared mining loop for one account. Platform-specific parts live in twitch/miner.js and kick/miner.js.
const { EventEmitter } = require('events');
const { Store } = require('./store');
const { Watcher } = require('./watcher');
const { withTimeout, isNetworkError } = require('./util');
const { isRepeatable } = require('./rewards');

const TICK_MS = 60 * 1000;
// Speed guard: Twitch normally counts about 1 minute per minute (in small batches). If it counts far less
// over a whole window, the player gets reloaded (what pause + continue does by hand); if it is still slow
// after that, DropMiner moves to another stream. Kick reports progress more coarsely, so it gets longer windows.
const PACE = {
    twitch: { windowMs: 8 * 60 * 1000, minGain: 3, afterReloadMs: 7 * 60 * 1000 },
    kick: { windowMs: 12 * 60 * 1000, minGain: 1, afterReloadMs: 8 * 60 * 1000 }
};
const BAD_CHANNEL_MS = 30 * 60 * 1000;
const URGENT_MS = 24 * 60 * 60 * 1000;        // "ends soon" = within 24 hours
const NO_CHANNEL_RETRY_MS = 5 * 60 * 1000;    // campaign with nobody live: look again after 5 min
const TICK_LIMIT_MS = 6 * 60 * 1000;          // a check that takes longer than this is abandoned
const LOGIN_RECHECK_MS = 15 * 60 * 1000;      // logged out: check again in case it was a hiccup
const PLAN_EVERY_MS = 5 * 60 * 1000;          // look for a better stream every 5 minutes
const IDLE_PLAN_EVERY_MS = 3 * 60 * 1000;     // nobody live: look again after 3 minutes
const MIN_STAY_MS = 10 * 60 * 1000;           // stay at least 10 minutes on a stream (unless it stops counting)
const RESCUE_SLACK_MIN = 90;                  // a campaign with less spare time than this gets rescued first
const SWITCH_GAIN = 1.25;                     // another stream must be 25% better to switch

class BaseMiner extends EventEmitter {
    constructor({ account, store, log, notifier }) {
        super();
        this.account = account;
        this.store = store;
        this.log = log;
        this.notifier = notifier;
        this.campaigns = [];
        this.running = false;
        this.watcher = new Watcher({
            partition: account.partition,
            platform: account.platform,
            log,
            showWindow: () => store.settings.showWatchers,
            lowQuality: () => store.settings.lowQuality !== false,
            label: account.login || account.platform,
            icon: require('path').join(__dirname, '..', 'assets', 'icon.png'),
            onViewChange: viewing => this.setState({ viewing })
        });
        this.badChannels = new Map();
        this.noChannelUntil = new Map(); // campaignId -> time to look for a live channel again
        this.current = null; // { campaignId, channel: { login, displayName, id }, since, lastProgressAt, lastMinutes, checks }
        this.state = {
            accountId: account.id,
            platform: account.platform,
            login: account.login,
            status: account.paused ? 'PAUSED' : 'STARTING',
            message: account.paused ? 'Paused' : 'Starting…',
            lastCheck: null,
            nextCheck: null,
            viewing: false,
            heartbeat: Date.now()
        };
        this._wake = null;
    }

    // ---- lifecycle --------------------------------------------------------------
    start() {
        if (this.running) return;
        this.running = true;
        this.heartbeatTimer = setInterval(() => { this.state.heartbeat = Date.now(); }, 5000);
        this.progressTimer = setInterval(() => this.refreshLiveProgress(), 30000);
        this.loop();
    }

    stop() {
        this.running = false;
        clearInterval(this.heartbeatTimer);
        clearInterval(this.progressTimer);
        this.watcher.stop();
        if (this._wake) this._wake();
    }

    wake() { if (this._wake) this._wake(); }

    async loop() {
        while (this.running) {
            try {
                await this.step();
            } catch (error) {
                // Nothing may ever stop the loop: log it and try again next minute.
                this.log.error(`Unexpected: ${error?.stack || error}`);
            }
            this.state.lastCheck = Date.now();
            this.state.nextCheck = Date.now() + TICK_MS;
            this.emitUpdate();
            await new Promise(resolve => {
                const timer = setTimeout(resolve, TICK_MS);
                this._wake = () => { clearTimeout(timer); resolve(); };
            });
            this._wake = null;
        }
    }

    async step() {
        if (this.account.paused) {
            this.watcher.stop();
            this.current = null;
            this.setState({ status: 'PAUSED', message: 'Paused', messageKey: null, game: null, channel: null, rewards: [] });
            return;
        }
        if (this.state.status === 'LOGIN_REQUIRED') {
            await this.maybeRecoverLogin();
            if (this.state.status === 'LOGIN_REQUIRED') return;
        }
        if (this.pendingTick) {
            // The last check got stuck and was abandoned; don't start a second one next to it.
            this.log.warn('The previous check is still running, skipping this one.');
            return;
        }
        const started = Date.now();
        while (this.busy && Date.now() - started < 60000) await new Promise(r => setTimeout(r, 200));
        this.busy = true;
        try {
            const tick = this.tick();
            this.pendingTick = tick;
            tick.catch(() => {}).finally(() => { if (this.pendingTick === tick) this.pendingTick = null; });
            await withTimeout(tick, TICK_LIMIT_MS, 'The check');
            this.failures = 0;
            if (this.state.status === 'ERROR') this.setState({ status: this.watcher.active ? 'MINING' : 'IDLE', message: null, messageKey: null });
        } catch (error) {
            if (error.isAuth) {
                this.watcher.stop();
                this.current = null;
                this.loggedOutAt = Date.now();
                this.setState({ status: 'LOGIN_REQUIRED', message: 'Login expired. Press Log in again.', messageKey: null });
                this.notifier.accountProblem(this.account, 'Login expired. Press Log in again.');
                return;
            }
            this.failures = (this.failures || 0) + 1;
            const offline = isNetworkError(error);
            if (offline) this.log.warn(`No connection to ${this.account.platform === 'kick' ? 'Kick' : 'Twitch'} (${error.message}). Trying again in a minute.`);
            else this.log.error(error.message);
            // Keep showing the stream being watched; only say "problem" when nothing is running.
            if (!this.watcher.active || this.failures >= 3) {
                this.setState({
                    status: this.watcher.active ? 'MINING' : 'ERROR',
                    message: offline ? 'No internet connection. Trying again in a minute.' : error.message,
                    messageKey: offline ? 'No internet connection. Trying again in a minute.' : null
                });
            }
        } finally {
            this.busy = false;
        }
    }

    /** Logged out: every 15 minutes, check whether the login works again (it can be a short Twitch/Kick hiccup). */
    async maybeRecoverLogin() {
        if (!this.recheckLogin || Date.now() - (this.loggedOutAt || 0) < LOGIN_RECHECK_MS) return;
        this.loggedOutAt = Date.now();
        try {
            if (await withTimeout(this.recheckLogin(), 60000, 'Login check')) {
                this.log.info('The login works again, continuing.');
                this.notifier.clearProblems(this.account.id);
                this.setState({ status: 'STARTING', message: 'Starting…', messageKey: null });
            }
        } catch {
            // still logged out
        }
    }

    /** Real progress from Twitch/Kick between the full checks, so the bars move live. */
    async refreshLiveProgress() {
        if (this.busy || !this.current || this.account.paused || this.state.status !== 'MINING' || !this.liveProgress) return;
        this.busy = true;
        try {
            await withTimeout(this.liveProgress(), 60000, 'Live progress');
            const campaign = this.campaigns.find(c => c.id === this.current?.campaignId);
            if (campaign && this.current) this.publishMining(campaign);
            if (this.forceInventory || this.forceProgress) this.wake();
        } catch (error) {
            if (error.isAuth) this.wake();
            else this.log.debug(`Live progress: ${error.message}`);
        } finally {
            this.busy = false;
        }
    }

    setState(patch) {
        Object.assign(this.state, patch);
        this.emitUpdate();
    }

    emitUpdate() { this.emit('update', this.state); }

    /** Shows the stream being mined in a window with sound, or hides it again. Mining never stops. */
    viewStream(on) {
        if (!this.watcher.channel) return false;
        return this.watcher.setVisible(on);
    }

    // ---- shared logic -----------------------------------------------------------
    gameKeyOf(campaign) { return Store.gameKey(campaign.game?.name); }

    isActive(campaign, now = Date.now()) {
        return campaign.status === 'ACTIVE'
            && (!campaign.startAt || campaign.startAt <= now)
            && (!campaign.endAt || campaign.endAt > now);
    }

    pendingRewards(campaign) {
        const now = Date.now();
        return campaign.rewards.filter(reward => !reward.claimed
            && reward.required > 0
            && (reward.current || 0) < reward.required
            && (!reward.endAt || reward.endAt > now)
            && (!reward.startAt || reward.startAt <= now));
    }

    /** Position of a campaign in your queue (0 = first), or null when it isn't pinned. */
    pinIndex(campaign) {
        const queue = Array.isArray(this.store.data?.queue) ? this.store.data.queue : [];
        const platform = campaign.platform || this.account.platform;
        const i = queue.findIndex(q => q.platform === platform && String(q.campaignId) === String(campaign.id));
        return i < 0 ? null : i;
    }

    /** Rewards that can still be finished before they (or their campaign) end. */
    achievableRewards(campaign, now = Date.now()) {
        return this.pendingRewards(campaign).filter(reward => {
            const ends = Math.min(reward.endAt || Infinity, campaign.endAt || Infinity);
            if (ends === Infinity) return true;
            const minutesLeft = (ends - now) / 60000;
            return reward.required - (reward.current || 0) <= minutesLeft + 1;
        });
    }

    /** Ends within 24h and can still be finished: these go first so nothing is missed. */
    isUrgent(campaign, now = Date.now()) {
        return this.store.settings.endingSoonFirst !== false && Boolean(campaign.endAt)
            && campaign.endAt - now < URGENT_MS && this.achievableRewards(campaign, now).length > 0;
    }

    /**
     * Every campaign worth mining, best first:
     * 0. your queue (pinned campaigns, in your order, even for games you don't mine),
     * 1. campaigns that end within 24h (soonest first), 2. your game order, 3. ones that can be finished,
     * 4. the one ending soonest. The campaign already being earned stays on top inside its group.
     */
    orderedCampaigns() {
        const now = Date.now();
        const order = this.store.minedGameKeys(this.account.id);
        const rank = new Map(order.map((key, i) => [key, i]));
        const list = this.campaigns
            .filter(c => (rank.has(this.gameKeyOf(c)) || this.pinIndex(c) != null) && this.isActive(c, now))
            .filter(c => c.connected !== false && this.pendingRewards(c).length > 0)
            .filter(c => !((this.claimBlocked?.get(c.id) || 0) > now))
            .map(c => ({ c, pin: this.pinIndex(c) ?? Infinity, urgent: this.isUrgent(c, now), game: rank.get(this.gameKeyOf(c)) ?? order.length, finishable: this.achievableRewards(c, now).length > 0 }));
        const currentId = this.current?.campaignId;
        list.sort((a, b) => ((a.pin - b.pin) || 0)
            || (b.urgent - a.urgent)
            || (a.urgent && b.urgent ? (a.c.endAt - b.c.endAt) : 0)
            || (a.game - b.game)
            || (b.finishable - a.finishable)
            || ((b.c.id === currentId) - (a.c.id === currentId))
            || ((a.c.endAt || Infinity) - (b.c.endAt || Infinity)));
        return list.map(x => x.c);
    }

    pickCampaign() { return this.orderedCampaigns()[0] || null; }

    // ---- smart stream + game planner (shared by Twitch and Kick) -------------------
    //
    // Watching one stream moves forward EVERY campaign that stream counts for. So instead of picking a
    // campaign and then a stream, DropMiner looks at the live streams for all your games and picks the one
    // that earns the most rewards that can still be finished, with campaigns close to their deadline first.

    /** What each campaign is worth right now: finishable rewards, watch time still needed, slack before it ends. */
    campaignValues(ordered, now = Date.now()) {
        const order = this.store.minedGameKeys(this.account.id);
        const rank = new Map(order.map((key, i) => [key, i]));
        const games = Math.max(1, order.length);
        const soonFirst = this.store.settings.endingSoonFirst !== false;
        return ordered.map(c => {
            const achievable = this.achievableRewards(c, now);
            if (!achievable.length) return null;
            const need = Math.max(...achievable.map(r => Math.max(0, r.required - (r.current || 0))));
            const left = c.endAt ? (c.endAt - now) / 60000 : Infinity;
            const slack = left - need;
            const gameRank = rank.get(this.gameKeyOf(c)) ?? games;
            // Deadline pressure: about to miss it > tight > ends today > relaxed.
            const weight = !soonFirst ? 1 : slack < RESCUE_SLACK_MIN ? 50 : slack < 6 * 60 ? 4 : left < 24 * 60 ? 2 : 1;
            const pref = 1 + 0.15 * (games - gameRank) / games; // your My games order breaks near-ties
            const listed = c.channels?.length ? new Set(c.channels.map(ch => String(ch.login).toLowerCase())) : null;
            const pin = this.pinIndex(c);
            return { c, value: achievable.length, need, left, slack, gameRank, weight, pref, listed, pin };
        }).filter(Boolean);
    }

    /** Which campaigns a live stream counts for. */
    servedBy(stream, values) {
        const login = String(stream.login).toLowerCase();
        return values.filter(v => {
            if (!this.streamMatchesGame(v.c, stream)) return false;
            if (v.listed?.has(login)) return true;
            if (stream.exact) return stream.exact.has(String(v.c.id));
            return !v.listed; // "any channel with drops on" campaigns count on every drops stream of the game
        });
    }

    scoreServed(served) {
        if (!served.length) return 0;
        // Your queue beats everything: the stream that earns the highest pinned campaign wins.
        const pins = served.filter(v => v.pin != null).map(v => v.pin);
        const pinBonus = pins.length ? 1e6 * (1000 - Math.min(...pins)) : 0;
        return pinBonus + this.scoreUnpinned(served);
    }

    scoreUnpinned(served) {
        if (this.store.settings.endingSoonFirst === false) {
            // Strict My games order: the best-ranked game wins, then the most rewards.
            const best = Math.min(...served.map(v => v.gameRank));
            return 1000 * (100 - best) + served.filter(v => v.gameRank === best).reduce((n, v) => n + v.value, 0);
        }
        return served.reduce((n, v) => n + v.value * v.weight * v.pref, 0);
    }

    rateStream(stream, values) {
        const served = this.servedBy(stream, values);
        return { ...stream, served, score: served.length ? this.scoreServed(served) + Math.log10((stream.viewers || 0) + 1) * 0.01 : 0 };
    }

    /** Ranks live streams (platform files gather them, using caches and a request budget). */
    async planStreams(values) {
        const streams = await this.gatherStreams(values);
        let ranked = streams.map(s => this.rateStream(s, values)).filter(s => s.served.length).sort((a, b) => b.score - a.score);
        if (this.refineStreams && ranked.length) {
            // Ask the platform exactly which campaigns the best few streams count for (cached, so cheap).
            await this.refineStreams(ranked.slice(0, 3)).catch(() => {});
            ranked = ranked.map(s => this.rateStream(s, values)).filter(s => s.served.length).sort((a, b) => b.score - a.score);
        }
        return ranked;
    }

    /** The stream being watched, scored with what we already know (no new requests). */
    rateCurrent(values) {
        const ch = this.current.channel;
        const stream = { ...ch, exact: this.knownExact?.(ch) || null };
        return this.rateStream(stream, values);
    }

    /**
     * Picks what to watch. Returns the campaign shown as "main" (the most valuable one the stream counts for),
     * or null when there's nothing to do. Switches only when another stream is clearly better (25% more),
     * when it saves a campaign that is about to run out of time, or when the current one stops counting.
     */
    async chooseCampaign() {
        const now = Date.now();
        const ordered = this.orderedCampaigns();
        if (!ordered.length) {
            this.watcher.stop();
            this.current = null;
            this.publishIdle();
            return null;
        }
        let problem = this.watcherProblem();
        if (problem && /went offline/.test(problem) && this.stillLive) {
            // The page can look offline for a moment; ask Twitch/Kick before leaving a stream that is still live.
            const live = await this.stillLive(this.current.channel.login).catch(() => null);
            if (live !== false) {
                this.log.debug(`${this.current.channel.login} looked offline in the player but is still live, staying.`);
                problem = null;
            }
        }
        if (problem) {
            this.log.info(`${problem}, looking for another live channel.`);
            this.markBad(this.current.channel.login, 10 * 60 * 1000);
            this.current = null;
        }

        const values = this.campaignValues(ordered, now);
        this.lastValues = values;
        if (!values.length) {
            // Rewards are left, but none can be finished before their campaigns end.
            this.watcher.stop();
            this.current = null;
            this.publishIdle();
            return null;
        }
        const watching = Boolean(this.current && this.watcher.active);
        const signature = values.map(v => `${v.c.id}:${v.value}`).join('|');
        let due = !watching || this.forcePlan || signature !== this.planSignature
            || now - (this.lastPlanAt || 0) > PLAN_EVERY_MS;
        if (!watching && now < (this.nextPlanAt || 0) && signature === this.planSignature && !this.forcePlan) due = false;

        if (watching && !due) {
            const cur = this.rateCurrent(values);
            if (cur.served.length) return this.useStream(cur, false);
            due = true; // the stream no longer counts for anything: plan now
        }
        if (!due) return null; // idle and recently found nobody live: wait a bit before asking again

        this.lastPlanAt = now;
        this.planSignature = signature;
        this.forcePlan = false;
        let ranked = [];
        try {
            ranked = await this.planStreams(values);
        } catch (error) {
            if (error.isAuth) throw error;
            this.log.warn(`Could not look for streams: ${error.message}`);
        }
        this.lastRanked = ranked.slice(0, 5);
        if (watching && this.current) {
            const cur = ranked.find(s => s.login === this.current.channel.login) || this.rateCurrent(values);
            const best = ranked[0];
            if (!best || best.login === cur.login) return cur.served.length ? this.useStream(cur, false) : this.goIdle(ordered);
            const stayed = now - this.current.since;
            const soonFirst = this.store.settings.endingSoonFirst !== false;
            const rescues = soonFirst && best.served.some(v => v.slack < RESCUE_SLACK_MIN && !cur.served.includes(v));
            const better = best.score > cur.score * SWITCH_GAIN + 0.05;
            const topPin = list => Math.min(Infinity, ...list.served.filter(v => v.pin != null).map(v => v.pin));
            const pinned = topPin(best) < topPin(cur); // a campaign higher in your queue just became watchable
            if (cur.served.length && !pinned) {
                // Stay on a pinned campaign until it's done (only a campaign higher in your queue moves it).
                // Finish what you started: once a reward is under way, stay until it's done
                // (unless something higher in your queue goes live, or another campaign would run out of time).
                const started = this.finishingCurrent(cur, values);
                const curPinned = topPin(cur) !== Infinity;
                if (curPinned || (started && !rescues)) return this.useStream(cur, false);
                if (!rescues && !(better && stayed > MIN_STAY_MS)) return this.useStream(cur, false);
            }
            const why = pinned ? 'next in your queue' : rescues ? 'saves a campaign that is about to run out of time' : !cur.served.length ? 'the current stream no longer counts' : 'earns more';
            this.log.info(`Switching to ${best.displayName || best.login}: ${why}.`);
            return this.useStream(best, true);
        }
        if (!ranked.length) return this.goIdle(ordered);
        return this.useStream(ranked[0], true);
    }

    /** The campaign being earned has a reward in progress that can still be finished on this stream. */
    finishingCurrent(cur, values) {
        const id = this.current?.campaignId;
        const v = cur.served.find(x => String(x.c.id) === String(id));
        if (!v) return false;
        return this.achievableRewards(v.c).some(r => (r.current || 0) > 0 && (r.current || 0) < r.required);
    }

    goIdle(ordered) {
        this.watcher.stop();
        this.current = null;
        this.nextPlanAt = Date.now() + IDLE_PLAN_EVERY_MS;
        const games = [...new Set(ordered.map(c => c.game?.name))].slice(0, 3).join(', ');
        this.publishIdle(`Nobody is live with drops for ${games} right now. Checking again every few minutes.`,
            'Nobody is live with drops for {games} right now. Checking again every few minutes.', { games });
        return null;
    }

    /** Watches `stream` (switching when asked) and returns its most valuable campaign. */
    async useStream(stream, switching) {
        const main = [...stream.served].sort((a, b) => ((a.pin ?? Infinity) - (b.pin ?? Infinity) || 0)
            || (b.weight * b.value * b.pref - a.weight * a.value * a.pref)
            || ((a.c.endAt || Infinity) - (b.c.endAt || Infinity)))[0].c;
        const now = Date.now();
        if (switching || !this.current || this.current.channel.login !== stream.login) {
            this.current = {
                campaignId: main.id,
                gameKey: this.gameKeyOf(main),
                channel: { login: stream.login, displayName: stream.displayName || stream.login, id: stream.id || null, viewers: stream.viewers || 0, gameId: stream.gameId || null, gameName: stream.gameName || null },
                since: now,
                lastProgressAt: now,
                lastMinutes: null,
                lastStreamCheck: now
            };
            this.watcher.lastState = null;
            await this.watcher.watch(stream.login);
            const names = stream.served.map(v => v.c.name).slice(0, 3).join(', ');
            const rewards = stream.served.reduce((n, v) => n + v.value, 0);
            this.log.info(`Watching ${stream.displayName || stream.login}: ${rewards} reward(s) across ${stream.served.length} campaign(s) (${names}).`);
            if (this.isUrgent(main)) this.log.info(`"${main.name}" (${main.game?.name}) ends soon, earning it first.`);
        } else if (this.current.campaignId !== main.id) {
            this.log.info(`Now earning "${main.name}" on the same stream (${stream.login}).`);
            this.current.campaignId = main.id;
            this.current.gameKey = this.gameKeyOf(main);
            this.current.lastProgressAt = now;
        }
        this.current.served = stream.served.map(v => v.c.id);
        return main;
    }

    /** Rough time to finish everything in a game: campaigns on different channel lists must take turns. */
    gameEstimate(gameKey, values = this.lastValues || []) {
        const list = values.filter(v => this.gameKeyOf(v.c) === gameKey);
        if (!list.length) return null;
        const listed = list.filter(v => v.listed);
        const groups = [];
        for (const v of listed) {
            const joined = groups.filter(g => g.some(o => [...o.listed].some(l => v.listed.has(l))));
            const merged = [v, ...joined.flat()];
            for (const g of joined) groups.splice(groups.indexOf(g), 1);
            groups.push(merged);
        }
        const turns = groups.reduce((n, g) => n + Math.max(...g.map(v => v.need)), 0);
        const anyNeed = Math.max(0, ...list.filter(v => !v.listed).map(v => v.need));
        return { minutes: Math.round(Math.max(turns, anyNeed)), streams: Math.max(1, groups.length), campaigns: list.length };
    }

    /** Can the stream we're watching right now also earn this campaign? (avoids reloading the player) */
    channelServes(campaign) {
        if (!this.current?.channel || !this.watcher.active) return false;
        if (this.current.gameKey && this.current.gameKey !== this.gameKeyOf(campaign)) return false;
        if (campaign.channels?.length) return campaign.channels.some(ch => ch.login === this.current.channel.login);
        return true;
    }

    /** The hidden player went offline or got raided/redirected to another channel. */
    watcherProblem() {
        const state = this.watcher.lastState;
        if (!this.current || !state || Date.now() - (state.at || 0) > 90000) return null;
        if (state.offline) return `${this.current.channel.login} went offline`;
        if (state.path && state.path !== this.current.channel.login.toLowerCase() && !['videos', 'directory', 'popout'].includes(state.path)) {
            return `the player moved from ${this.current.channel.login} to ${state.path} (raid or host)`;
        }
        return null;
    }

    unlinkedWanted() {
        const keys = new Set(this.store.minedGameKeys(this.account.id));
        return this.campaigns.filter(campaign => keys.has(this.gameKeyOf(campaign))
            && this.isActive(campaign) && campaign.connected === false && this.pendingRewards(campaign).length);
    }

    markBad(login, ms = BAD_CHANNEL_MS) { this.badChannels.set(login, Date.now() + ms); }
    isBad(login) {
        const until = this.badChannels.get(login);
        if (!until) return false;
        if (until < Date.now()) { this.badChannels.delete(login); return false; }
        return true;
    }

    /** Called with the campaign being mined and the minutes now reported for it. */
    /** Highest minutes reported for the campaign being earned. */
    campaignMinutes() {
        const campaign = this.current && this.campaigns.find(c => c.id === this.current.campaignId);
        if (!campaign) return null;
        return Math.max(0, ...campaign.rewards.map(r => r.current || 0));
    }

    /**
     * Called with each progress reading. `fresh` is false when the reading could not be refreshed
     * (no internet, site down): that says nothing about the stream, so it is never held against it.
     */
    trackProgress(minutes, fresh = true) {
        const cur = this.current;
        if (!cur || !fresh) return;
        const now = Date.now();
        const value = Math.max(minutes ?? -1, this.campaignMinutes() ?? -1);
        if (value < 0) return;
        // Minutes went backwards: Twitch moved to another campaign on the same stream. Measure again from here.
        const lastSample = cur.samples?.[cur.samples.length - 1];
        if (lastSample && value < lastSample.value) {
            cur.samples = [];
            cur.paceFrom = now;
            cur.reloadedAt = null;
            cur.lastMinutes = value;
        }
        if (value > (cur.lastMinutes ?? -1)) {
            if (cur.lastMinutes != null) cur.lastProgressAt = now;
            cur.lastMinutes = value;
        }
        // Minutes belong to one campaign: start measuring again when the campaign being earned changes.
        if (cur.paceCampaign !== cur.campaignId) {
            if (cur.paceCampaign !== undefined) cur.paceFrom = now; // a real change, not the first reading
            cur.paceCampaign = cur.campaignId;
            cur.samples = [];
            cur.reloadedAt = null;
        }
        const pace = PACE[this.account.platform] || PACE.twitch;
        cur.samples = (cur.samples || []).filter(s => now - s.at <= pace.windowMs + 5 * 60 * 1000);
        cur.samples.push({ at: now, value });

        const span = cur.reloadedAt ? pace.afterReloadMs : pace.windowMs;
        const judgeFrom = Math.max(cur.since || 0, cur.paceFrom || 0, cur.reloadedAt || 0);
        if (now - judgeFrom < span) return;
        let base = null;
        // Readings come every 30-60s, so the first one after the window starts counts as its start.
        for (const sample of cur.samples) if (sample.at <= now - span + 61 * 1000) base = sample;
        if (!base) return; // not enough readings yet
        const gained = value - base.value;
        const windowMin = Math.round((now - base.at) / 60000);
        const site = this.account.platform === 'kick' ? 'Kick' : 'Twitch';

        if (gained >= pace.minGain) {
            if (cur.reloadedAt) {
                this.log.info(`${site} is counting again on ${cur.channel.login} after the reload.`);
                cur.reloadedAt = null;
                cur.paceFrom = now;
            }
            return;
        }
        if (!cur.reloadedAt) {
            this.log.info(`${site} counted only ${gained} min in the last ${windowMin} min on ${cur.channel.login}, reloading the stream.`);
            cur.reloadedAt = now;
            cur.samples = [{ at: now, value }];
            this.watcher.reload().catch(() => {});
            return;
        }
        this.log.warn(`${site} still counted only ${gained} min in ${windowMin} min after reloading ${cur.channel.login}, trying another channel.`);
        this.markBad(cur.channel.login, 10 * 60 * 1000);
        this.current = null;
    }

    publishMining(campaign) {
        const now = Date.now();
        const pending = this.pendingRewards(campaign);
        const next = pending[0];
        const rewards = campaign.rewards.map(reward => ({
            id: reward.id,
            name: reward.name,
            image: reward.image,
            current: Math.min(reward.current || 0, reward.required || 0),
            required: reward.required,
            claimed: reward.claimed,
            owned: Boolean(reward.owned),
            repeatable: isRepeatable(String(reward.name || '')),
            isCurrent: next ? reward.id === next.id : false
        }));
        const left = this.platformMinutesLeft(campaign);
        // Everything else this stream is earning at the same time.
        const served = (this.current?.served || []).map(id => this.campaigns.find(c => c.id === id)).filter(c => c && c.id !== campaign.id);
        const also = served.map(c => {
            const pending = this.achievableRewards(c, now);
            const next = pending.slice().sort((a, b) => (a.required - (a.current || 0)) - (b.required - (b.current || 0)))[0];
            return {
                id: c.id, name: c.name, game: c.game?.name, endsAt: c.endAt || null, rewardsLeft: pending.length,
                next: next ? { name: next.name, image: next.image || null, current: Math.min(next.current || 0, next.required), required: next.required } : null
            };
        }).filter(x => x.rewardsLeft > 0);
        const earningRewards = this.achievableRewards(campaign, now).length + also.reduce((n, x) => n + x.rewardsLeft, 0);
        const estimate = this.gameEstimate(this.gameKeyOf(campaign));
        this.setState({
            status: 'MINING',
            also,
            earningRewards,
            earningCampaigns: also.length + 1,
            gameEstimate: estimate,
            message: null,
            game: campaign.game?.name,
            gameImage: campaign.game?.image,
            campaignId: campaign.id,
            campaignName: campaign.name,
            campaignEndsAt: campaign.endAt,
            channel: this.current?.channel?.login || null,
            channelDisplay: this.current?.channel?.displayName || null,
            rewards,
            minutesLeftAll: left,
            urgent: this.isUrgent(campaign),
            ready: this.readySummary(),
            updatedAt: now,
            messageKey: null,
            messageVars: null,
            warning: null,
            warningKey: null,
            warningVars: null
        });
    }

    /** Idle status. `key`/`vars` let the window show the message in the user's language. */
    publishIdle(message, key = null, vars = null) {
        const unlinked = this.unlinkedWanted();
        const games = unlinked.map(c => c.game.name).filter((v, i, a) => a.indexOf(v) === i).join(', ');
        this.setState({
            ready: this.readySummary(),
            status: 'IDLE',
            message: message || 'Nothing to mine',
            messageKey: key,
            messageVars: vars,
            game: null,
            channel: null,
            rewards: [],
            campaignName: null,
            also: [],
            gameEstimate: null,
            warning: unlinked.length ? `${games}: link your game account to mine these drops.` : null,
            warningKey: unlinked.length ? '{games}: link your game account to mine these drops.' : null,
            warningVars: unlinked.length ? { games } : null
        });
    }

    // ---- claiming (shared by Twitch and Kick) -------------------------------------
    readyRewards() {
        const out = [];
        for (const campaign of this.campaigns) {
            for (const reward of campaign.rewards) {
                if (!reward.claimed && reward.required && (reward.current || 0) >= reward.required) out.push({ campaign, reward });
            }
        }
        return out;
    }

    readySummary() {
        return this.readyRewards().slice(0, 12).map(({ campaign, reward }) => ({
            campaignId: campaign.id, campaign: campaign.name, game: campaign.game?.name, rewardId: reward.id, reward: reward.name, image: reward.image
        }));
    }

    /** Claims every finished reward (when auto-claim is on), or tells you they're ready (when it's off). */
    async claimFinished() {
        this.claimFails = this.claimFails || new Map();
        this.readyNotified = this.readyNotified || new Set();
        const auto = this.store.settings.autoClaim !== false;
        for (const { campaign, reward } of this.readyRewards()) {
            if (!auto) {
                const key = `${campaign.id}:${reward.id}`;
                if (!this.readyNotified.has(key)) {
                    this.readyNotified.add(key);
                    this.log.info(`"${reward.name}" is ready to claim (auto-claim is off).`);
                    this.notifier.ready(this.account, campaign, reward);
                }
                continue;
            }
            if ((this.claimFails.get(reward.id) || 0) > Date.now()) continue;
            const result = await this.claimOne(campaign, reward);
            if (!result.ok) this.claimFails.set(reward.id, Date.now() + 10 * 60 * 1000);
        }
        this.state.ready = this.readySummary();
    }

    /** Claims the ready rewards right now (the "Claim now" button). */
    async claimReady(campaignId) {
        const results = [];
        for (const { campaign, reward } of this.readyRewards()) {
            if (campaignId && campaign.id !== campaignId) continue;
            results.push(await this.claimOne(campaign, reward, { manual: true }));
        }
        this.state.ready = this.readySummary();
        this.emitUpdate();
        return {
            claimed: results.filter(r => r.ok).length,
            problems: results.filter(r => !r.ok).map(r => ({ message: r.message, key: r.key, vars: r.vars, linkUrl: r.linkUrl, notLinked: r.reason === 'not-linked' }))
        };
    }

    /** One claim, with a clear reason when it fails. Returns { ok, reason, message, linkUrl }. */
    async claimOne(campaign, reward, { manual = false } = {}) {
        let result;
        try {
            result = await this.platformClaim(campaign, reward);
        } catch (error) {
            if (error.isAuth) throw error;
            result = { ok: false, detail: `${error.message} ${error.body || ''}` };
        }
        if (!result.ok) return this.claimProblem(campaign, reward, result.detail, manual);

        reward.claimed = true;
        const drops = this.store.data.claimedDrops || (this.store.data.claimedDrops = {});
        drops[`${this.account.id}:${campaign.id}:${reward.id}`] = Date.now(); // per account: never shared between accounts
        const cutoff = Date.now() - 90 * 86400000;
        for (const [key, at] of Object.entries(drops)) if (at < cutoff) delete drops[key];
        this.log.info(`Claimed "${reward.name}" (${campaign.game?.name}).`);
        this.store.addClaim({
            accountId: this.account.id,
            login: this.account.login,
            platform: this.account.platform,
            game: campaign.game?.name,
            campaign: campaign.name,
            reward: reward.name,
            image: reward.image
        });
        this.notifier.claimed(this.account, campaign, reward);
        if (this.claimIssues?.delete(campaign.id)) this.setState({ claimIssues: [...this.claimIssues.values()] });
        this.claimBlocked?.delete(campaign.id);
        this.onClaimed();
        return { ok: true, reason: 'claimed' };
    }

    onClaimed() {}

    claimProblem(campaign, reward, detail, manual) {
        const platform = this.account.platform === 'kick' ? 'Kick' : 'Twitch';
        const notLinked = /link|connect|unlinked|account[_ ]?required/i.test(detail || '')
            || campaign.connected === false || campaign.linkGuess?.state === 'no';
        const owner = campaign.owner || campaign.game?.name || 'game';
        const reason = String(detail || 'no reason given').trim().slice(0, 120);
        const message = notLinked
            ? `Can't claim "${reward.name}": your ${owner} account isn't linked to ${platform} (${this.account.login}). Link it, then the reward can be claimed.`
            : `Couldn't claim "${reward.name}" (${reason}).${manual ? '' : ' Trying again in 10 minutes.'}`;
        // The window and notifications show this in the user's language.
        const key = notLinked ? 'notLinked' : 'failed';
        const vars = { reward: reward.name, owner, platform, login: this.account.login, detail: reason, retry: !manual };
        this.log.warn(message);
        this.claimIssues = this.claimIssues || new Map();
        this.claimIssues.set(campaign.id, {
            campaignId: campaign.id, campaign: campaign.name, game: campaign.game?.name, reward: reward.name,
            linkUrl: campaign.linkUrl || null, notLinked, message, key, vars, at: Date.now()
        });
        if (notLinked) {
            // Don't spend watch time on a campaign that can't be claimed; look again in 30 minutes.
            this.claimBlocked = this.claimBlocked || new Map();
            this.claimBlocked.set(campaign.id, Date.now() + 30 * 60 * 1000);
            this.notifier.claimProblem(this.account, campaign, reward, vars);
        }
        this.setState({ claimIssues: [...this.claimIssues.values()] });
        return { ok: false, reason: notLinked ? 'not-linked' : 'failed', message, key, vars, linkUrl: campaign.linkUrl || null };
    }
}

module.exports = { BaseMiner, TICK_MS };
