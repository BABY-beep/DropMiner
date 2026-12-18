// Small JSON store in the app's userData folder. Twitch tokens are encrypted with
// Windows DPAPI (Electron safeStorage) so they can't be read from the file by other users.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, safeStorage } = require('electron');
const { EventEmitter } = require('events');

const DEFAULTS = {
    accounts: [],
    games: [],
    queue: [], // pinned campaigns, earned first in this order: { platform, campaignId, name, game, endAt, addedAt }
    settings: {
        discordWebhook: '',
        discordMention: '',
        desktopNotify: true,
        notifyNewCampaigns: true,
        notifyClaims: true,
        notifyEndingSoon: true,
        notifyAccountProblems: true,
        expireDiscordMessages: true,
        launchAtStartup: false,
        startMinimized: false,
        closeToTray: true,
        showWatchers: false,
        lowQuality: true,
        endingSoonFirst: true,
        autoClaim: true,
        keepAwake: true,
        language: 'en',
        // Free games & giveaways
        freebies: true,
        freeQuality: 'good',
        freeSteam: true,
        freeEpic: true,
        freeGog: true,
        freeUbisoft: true,
        freeItch: true,
        freeEa: true,
        freeBattlenet: true,
        freeRiot: true,
        freeXbox: true,
        freeRockstar: true,
        freeOtherPc: true,
        freeKeys: false,
        freeConsoles: false,
        freeMobile: false,
        freePrime: false,
        freeWeekends: false,
        freeOfficialOnly: false,
        freeLaunchers: true,
        notifyFreeGames: true,
        notifyGiveaways: true,
        freeDiscord: false
    },
    notified: {},      // campaignKey -> { at, messageId, endsAt, game }
    endingWarned: {},  // campaignKey -> true
    claims: [],        // newest first
    claimedDrops: {},  // "accountId:campaignId:dropId" -> time DropMiner claimed it (each account its own)
    freebies: { claimed: {}, hidden: {}, opened: {}, seen: {}, seeded: false }
};

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** The language of Windows, if DropMiner has it (first start only). */
function systemLanguage() {
    try {
        const list = [...(app.getPreferredSystemLanguages?.() || []), app.getLocale()];
        for (const tag of list) {
            const code = String(tag || '').toLowerCase().slice(0, 2);
            if (code === 'fr' || code === 'ar' || code === 'en') return code;
        }
    } catch {
        // fall through
    }
    return 'en';
}

class Store extends EventEmitter {
    constructor({ log } = {}) {
        super();
        this.log = log;
        this.file = path.join(app.getPath('userData'), 'dropminer.json');
        this.backupFile = this.file + '.bak';
        this.data = structuredClone(DEFAULTS);
        this.problem = null;
        const saved = this.readSaved();
        if (saved) this.data = this.clean(saved);
        if (!saved?.settings || !('language' in saved.settings)) this.data.settings.language = systemLanguage();
        this._timer = null;
        this._failedWrites = 0;
    }

    /**
     * Reads the saved file. If it is damaged (for example the PC lost power while saving), the last good
     * copy is used instead and the damaged file is kept aside, so accounts and settings are never wiped.
     */
    readSaved() {
        const read = file => JSON.parse(fs.readFileSync(file, 'utf-8'));
        let main;
        try {
            main = read(this.file);
            if (!isObject(main)) throw new Error('not an object');
            try { fs.copyFileSync(this.file, this.backupFile); } catch { /* backup is a bonus */ }
            return main;
        } catch (error) {
            if (error.code === 'ENOENT' && !fs.existsSync(this.backupFile)) return null; // first start
            if (error.code !== 'ENOENT') {
                const aside = this.file.replace(/\.json$/, `.damaged-${Date.now()}.json`);
                try { fs.renameSync(this.file, aside); } catch { /* leave it */ }
                this.problem = `The settings file was damaged (${error.message}). A copy was kept as ${path.basename(aside)}.`;
            }
        }
        try {
            const backup = read(this.backupFile);
            if (!isObject(backup)) return null;
            this.problem = (this.problem || 'The settings file was missing.') + ' Restored the last good copy.';
            return backup;
        } catch {
            return null;
        }
    }

    /** Makes sure every part of the saved data has the right shape, whatever is in the file. */
    clean(saved) {
        const data = structuredClone(DEFAULTS);
        const accounts = Array.isArray(saved.accounts) ? saved.accounts : [];
        data.accounts = accounts.filter(a => isObject(a) && a.id && a.login && (a.platform === 'twitch' || a.platform === 'kick'))
            .map(a => ({ ...a, id: String(a.id), login: String(a.login), partition: a.partition || `persist:acc-${a.id}`,
                skipGames: Array.isArray(a.skipGames) ? a.skipGames.filter(k => typeof k === 'string').slice(0, 500) : [] }));
        const games = Array.isArray(saved.games) ? saved.games : [];
        const seen = new Set();
        for (const g of games) {
            if (!isObject(g) || !g.name) continue;
            const key = Store.gameKey(g.name);
            if (!key || seen.has(key)) continue;
            seen.add(key);
            data.games.push({ ...g, key, name: String(g.name).slice(0, 100), mine: g.mine !== false, notify: g.notify !== false });
        }
        if (Array.isArray(saved.queue)) {
            const now = Date.now();
            const keys = new Set();
            data.queue = saved.queue.filter(q => isObject(q) && q.campaignId && (q.platform === 'twitch' || q.platform === 'kick')
                && !(Number.isFinite(q.endAt) && q.endAt < now))
                .filter(q => { const k = `${q.platform}:${q.campaignId}`; if (keys.has(k)) return false; keys.add(k); return true; })
                .slice(0, 50)
                .map(q => ({ platform: q.platform, campaignId: String(q.campaignId), name: String(q.name || '').slice(0, 200), game: String(q.game || '').slice(0, 100), endAt: Number.isFinite(q.endAt) ? q.endAt : null, addedAt: Number(q.addedAt) || now }));
        }
        const settings = isObject(saved.settings) ? saved.settings : {};
        for (const [key, fallback] of Object.entries(DEFAULTS.settings)) {
            if (typeof settings[key] === typeof fallback) data.settings[key] = settings[key];
        }
        if (!['en', 'fr', 'ar'].includes(data.settings.language)) data.settings.language = 'en';
        if (!['off', 'good', 'great'].includes(data.settings.freeQuality)) data.settings.freeQuality = 'good';
        if (isObject(saved.freebies)) {
            for (const key of ['claimed', 'hidden', 'opened', 'seen']) if (isObject(saved.freebies[key])) data.freebies[key] = saved.freebies[key];
            data.freebies.seeded = saved.freebies.seeded === true;
        }
        for (const key of ['notified', 'endingWarned', 'claimedDrops']) if (isObject(saved[key])) data[key] = saved[key];
        if (Array.isArray(saved.claims)) data.claims = saved.claims.filter(isObject).slice(0, 200);
        data.claimedDrops = ownClaims(data.claimedDrops, data.claims, data.accounts);
        return data;
    }

    save() {
        clearTimeout(this._timer);
        this._timer = setTimeout(() => this.flush(), 300);
        this.emit('change');
    }

    /** Writes the file safely: a temporary copy first, then swapped in. Never throws. */
    flush() {
        clearTimeout(this._timer);
        const text = JSON.stringify(this.data, null, 2);
        const tmp = this.file + '.tmp';
        try {
            fs.writeFileSync(tmp, text);
            try {
                fs.renameSync(tmp, this.file);
            } catch {
                // Antivirus or backup tools sometimes lock the file for a moment: write it directly.
                fs.writeFileSync(this.file, text);
                fs.rmSync(tmp, { force: true });
            }
            this._failedWrites = 0;
        } catch (error) {
            this._failedWrites += 1;
            this.log?.warn(`Could not save settings (${error.code || error.message}), trying again shortly.`);
            if (this._failedWrites < 20) this._timer = setTimeout(() => this.flush(), 5000 * this._failedWrites);
        }
    }

    get settings() { return this.data.settings; }

    // ---- secrets -------------------------------------------------------------
    encrypt(text) {
        if (!text) return null;
        if (safeStorage.isEncryptionAvailable()) {
            return 'enc:' + safeStorage.encryptString(text).toString('base64');
        }
        return 'plain:' + Buffer.from(text).toString('base64');
    }

    decrypt(value) {
        if (!value) return null;
        try {
            if (value.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(value.slice(4), 'base64'));
            if (value.startsWith('plain:')) return Buffer.from(value.slice(6), 'base64').toString();
        } catch {
            return null;
        }
        return null;
    }

    // ---- accounts ------------------------------------------------------------
    newAccountId() { return crypto.randomBytes(6).toString('hex'); }

    account(id) { return this.data.accounts.find(account => account.id === id); }

    upsertAccount(account) {
        const index = this.data.accounts.findIndex(existing => existing.id === account.id);
        if (index >= 0) this.data.accounts[index] = { ...this.data.accounts[index], ...account };
        else this.data.accounts.push(account);
        this.save();
    }

    removeAccount(id) {
        this.data.accounts = this.data.accounts.filter(account => account.id !== id);
        this.save();
    }

    // ---- games ---------------------------------------------------------------
    static gameKey(name) { return String(name || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }

    game(key) { return this.data.games.find(game => game.key === key); }

    upsertGame(name, patch = {}) {
        name = String(name || '').trim().slice(0, 100);
        const key = Store.gameKey(name);
        if (!key) return null;
        let game = this.game(key);
        if (!game) {
            game = { key, name, mine: true, notify: true, addedAt: Date.now() };
            this.data.games.push(game);
        }
        Object.assign(game, patch);
        this.save();
        return game;
    }

    removeGame(key) {
        this.data.games = this.data.games.filter(game => game.key !== key);
        this.save();
    }

    moveGame(key, delta) {
        const list = this.data.games;
        const index = list.findIndex(game => game.key === key);
        const target = index + delta;
        if (index < 0 || target < 0 || target >= list.length) return;
        [list[index], list[target]] = [list[target], list[index]];
        this.save();
    }

    /** Games to mine, in priority order. */
    /** Games to mine, in priority order. With an account: minus the games turned off for that account. */
    minedGameKeys(accountId) {
        const skip = new Set(accountId ? (this.account(accountId)?.skipGames || []) : []);
        return this.data.games.filter(game => game.mine && !skip.has(game.key)).map(game => game.key);
    }

    /** Turns one game on or off for one account (My games → the account chips under each game). */
    setGameForAccount(key, accountId, on) {
        const account = this.account(accountId);
        if (!account || !this.game(key)) return false;
        const skip = new Set(account.skipGames || []);
        if (on) skip.delete(key); else skip.add(key);
        account.skipGames = [...skip];
        this.save();
        return true;
    }

    addClaim(claim) {
        this.data.claims.unshift({ at: Date.now(), ...claim });
        this.data.claims = this.data.claims.slice(0, 200);
        this.save();
    }
}

/**
 * Before 2.8.11 a claim was saved without its account, so one account's claim made every other account
 * skip that reward. Old entries are given to the account that really claimed them (from the claim history,
 * saved at the same moment); ones that can't be traced are dropped, and Twitch's own inventory decides.
 */
function ownClaims(drops, claims, accounts) {
    const out = {};
    for (const [key, at] of Object.entries(drops || {})) {
        if (!Number.isFinite(at)) continue;
        const parts = key.split(':');
        if (parts.length >= 3) { out[key] = at; continue; }
        const match = (claims || []).find(c => c && c.accountId && Math.abs((c.at || 0) - at) < 5000);
        const twitch = (accounts || []).filter(a => a.platform === 'twitch');
        const owner = match?.accountId || (twitch.length === 1 ? twitch[0].id : null);
        if (owner) out[`${owner}:${key}`] = at;
    }
    return out;
}

module.exports = { Store };
