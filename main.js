const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, Tray, Menu, shell, session, nativeImage, dialog, powerSaveBlocker } = require('electron');
const { isRepeatable } = require('./src/rewards');
const I18N = require('./renderer/i18n.js');
const logger = require('./src/log');
const { Store } = require('./src/store');
const { Notifier } = require('./src/notifier');
const { TwitchMiner } = require('./src/twitch/miner');
const { KickMiner } = require('./src/kick/miner');
const { Updater } = require('./src/updater');
const { Freebies } = require('./src/freebies');
const PACKAGE = require('./package.json');
const { loginTwitch, loginKick } = require('./src/login');
const { TwitchFeed } = require('./src/feed');

// Keep hidden player windows running at full speed.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

if (!app.requestSingleInstanceLock()) {
    app.quit();
    process.exit(0);
}

// Never show Electron's "A JavaScript error occurred" box: log the problem and keep running.
process.on('uncaughtException', error => {
    try { logger.scoped('app').error(`Unexpected error: ${error?.stack || error}`); } catch { /* ignore */ }
});
process.on('unhandledRejection', reason => {
    try { logger.scoped('app').warn(`Unhandled problem: ${reason?.stack || reason}`); } catch { /* ignore */ }
});

let updater = null;
let freebies = null;
let mainWindow = null;
let tray = null;
let store = null;
let notifier = null;
let quitting = false;
const miners = new Map();       // accountId -> miner
const log = logger.scoped('app');
let loginJob = null;
let feed = null;

// ---------------------------------------------------------------------------------
function publicAccount(account) {
    const { tokenEnc, ...rest } = account;
    return rest;
}

const str = (value, fallback = '') => (value == null ? fallback : String(value));
const num = value => (Number.isFinite(Number(value)) ? Number(value) : 0);

/** Gives the window campaigns with every field it expects, whatever Twitch, Kick or the feed sent. */
function cleanCampaign(c) {
    const game = c.game && typeof c.game === 'object' ? c.game : {};
    return {
        ...c,
        id: str(c.id),
        name: str(c.name, 'Drops'),
        platform: c.platform === 'kick' ? 'kick' : 'twitch',
        game: { ...game, name: str(game.name, c.platform === 'kick' ? 'Kick' : 'Twitch'), image: typeof game.image === 'string' ? game.image : null },
        channels: (Array.isArray(c.channels) ? c.channels : []).filter(ch => ch && ch.login).map(ch => ({ ...ch, login: str(ch.login), displayName: str(ch.displayName || ch.login) })),
        rewards: (Array.isArray(c.rewards) ? c.rewards : []).filter(r => r && r.id != null).map(r => ({
            ...r, id: str(r.id), name: str(r.name, 'Reward'), required: num(r.required), current: num(r.current), repeatable: isRepeatable(str(r.name)),
            image: typeof r.image === 'string' ? r.image : null
        })),
        startAt: Number.isFinite(c.startAt) ? c.startAt : null,
        endAt: Number.isFinite(c.endAt) ? c.endAt : null
    };
}

function catalog() {
    const map = new Map();
    const perAccount = new Map(); // key -> [{ login, platform, connected, claimed, owned, total, claimedIds }]
    for (const miner of miners.values()) {
        for (const campaign of miner.campaigns) {
            const key = `${campaign.platform}:${campaign.id}`;
            const existing = map.get(key);
            if (!existing || (!existing.rewards.length && campaign.rewards.length)) map.set(key, campaign);
            const list = perAccount.get(key) || [];
            list.push({
                login: miner.account.login,
                platform: miner.account.platform,
                connected: campaign.connected,
                link: campaign.linkGuess || null,
                claimed: campaign.rewards.filter(r => r.claimed && !r.owned).length,
                owned: campaign.rewards.filter(r => r.owned).length,
                total: campaign.rewards.length,
                done: Object.fromEntries(campaign.rewards.filter(r => r.claimed).map(r => [r.id, r.owned ? 'owned' : 'claimed']))
            });
            perAccount.set(key, list);
        }
    }
    // Every other active Twitch campaign from the public feed (so Live Drops shows all of Twitch).
    for (const campaign of feed?.campaigns || []) {
        const key = `twitch:${campaign.id}`;
        const existing = map.get(key);
        if (!existing) map.set(key, campaign);
        else if (!existing.rewards.length && campaign.rewards.length) map.set(key, { ...campaign, ...existing, rewards: campaign.rewards, game: { ...campaign.game, ...Object.fromEntries(Object.entries(existing.game).filter(([, v]) => v)) } });
    }
    const out = [];
    for (const [key, campaign] of map) {
        try {
            out.push({ ...cleanCampaign(campaign), accounts: perAccount.get(key) || [] });
        } catch (error) {
            log.debug(`Skipped a campaign with bad data: ${error.message}`);
        }
    }
    return out;
}

/** Same as catalog() but never throws (a bad campaign must not blank the whole window). */
function safeCatalog() {
    try {
        return catalog();
    } catch (error) {
        log.warn(`Could not build the campaign list: ${error.message}`);
        return [];
    }
}

function inventory() {
    const out = [];
    for (const miner of miners.values()) {
        if (typeof miner.claimedHistory !== 'function') continue;
        let items = [];
        try { items = miner.claimedHistory(); } catch (error) { log.debug(`Inventory list: ${error.message}`); }
        out.push({ accountId: miner.account.id, login: miner.account.login, platform: miner.account.platform, items });
    }
    return out;
}

function snapshot() {
    return {
        accounts: store.data.accounts.map(publicAccount),
        games: store.data.games,
        queue: store.data.queue,
        settings: store.settings,
        miners: [...miners.values()].map(miner => miner.state),
        catalog: safeCatalog(),
        inventory: inventory(),
        claims: store.data.claims.slice(0, 50),
        update: updater ? { ...updater.state, notes: updater.state.notes || null } : { status: 'off' },
        version: app.getVersion(),
        startup: startupStatus(),
        freebies: freebiesView(),
        platforms: {
            twitch: store.data.accounts.some(a => a.platform === 'twitch'),
            kick: store.data.accounts.some(a => a.platform === 'kick')
        }
    };
}

/** Steam and the Epic launcher can open their own store pages; checked at most once a minute. */
let launcherCache = { at: 0, value: {} };
function launchers() {
    if (Date.now() - launcherCache.at < 60000) return launcherCache.value;
    const has = scheme => {
        try { return Boolean(app.getApplicationNameForProtocol?.(`${scheme}://`)); } catch { return false; }
    };
    const { LAUNCHERS } = require('./src/freebies');
    const value = {};
    for (const [id, launcher] of Object.entries(LAUNCHERS)) value[id] = launcher.schemes.some(has);
    launcherCache = { at: Date.now(), value };
    return launcherCache.value;
}

function freebiesView() {
    if (!freebies || !store?.settings?.freebies) return { on: false };
    try {
        const found = launchers();
        return { on: true, updatedAt: freebies.fetchedAt || null, error: freebies.error, launchers: found, ...freebies.view(found) };
    } catch (error) {
        log.warn(`Free games view failed: ${error.message}`);
        return { on: true, updatedAt: null, error: 'offline', launchers: {}, games: [], filtered: [], giveaways: [], userHidden: [], upcoming: [], worth: 0 };
    }
}

let broadcastTimer = null;
function broadcast() {
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
        broadcastTimer = null;
        try {
            if (windowReady()) mainWindow.webContents.send('state', snapshot());
            updateTray();
        } catch (error) {
            log.warn(`Could not update the window: ${error.message}`);
        }
    }, 400);
}

let catalogTimer = null;
function catalogChanged() {
    broadcast();
    clearTimeout(catalogTimer);
    catalogTimer = setTimeout(() => notifier.catalogUpdated(safeCatalog()).catch(e => log.warn(`Notifications: ${e.message}`)), 5000);
}

// ---------------------------------------------------------------------------------
function startMiner(account) {
    stopMiner(account.id);
    try {
        // Twitch/Kick pages in English for this account's hidden browser, so DropMiner can read them on any Windows language.
        const ses = session.fromPartition(account.partition);
        ses.setUserAgent(app.userAgentFallback, 'en-US,en;q=0.9');
    } catch (error) {
        log.debug(`Session setup: ${error.message}`);
    }
    const minerLog = logger.scoped(`${account.platform}:${account.login}`);
    const Miner = account.platform === 'twitch' ? TwitchMiner : KickMiner;
    const miner = new Miner({ account, store, log: minerLog, notifier });
    miner.on('update', broadcast);
    miner.on('campaigns', catalogChanged);
    if (account.platform === 'twitch' && feed) { miner.feedIds = feed.campaigns.map(c => c.id); miner.feedCampaigns = feed.campaigns; }
    miners.set(account.id, miner);
    miner.start();
}

function stopMiner(id) {
    const miner = miners.get(id);
    if (miner) {
        miner.stop();
        miner.removeAllListeners();
        miners.delete(id);
    }
}

// ---------------------------------------------------------------------------------
function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1280,
        height: 820,
        minWidth: 960,
        minHeight: 620,
        title: 'DropMiner',
        icon: path.join(__dirname, 'assets', 'icon.png'),
        backgroundColor: '#12172A',
        show: false,
        titleBarStyle: 'hidden',
        titleBarOverlay: { color: '#12172A', symbolColor: '#E8EBF5', height: 40 },
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true
        }
    });
    mainWindow.removeMenu();
    mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https:\/\//i.test(url)) shell.openExternal(url);
        return { action: 'deny' };
    });
    mainWindow.webContents.on('will-navigate', event => event.preventDefault());
    // If the window's page crashes or freezes, load it again instead of leaving a blank window.
    mainWindow.webContents.on('render-process-gone', (_event, details) => {
        log.warn(`The window crashed (${details.reason}), reloading it.`);
        setTimeout(() => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reload(); }, 1000);
    });
    let frozenTimer = null;
    mainWindow.on('unresponsive', () => {
        clearTimeout(frozenTimer);
        frozenTimer = setTimeout(() => {
            log.warn('The window stopped responding, reloading it.');
            if (windowReady()) mainWindow.webContents.forcefullyCrashRenderer();
        }, 15000);
    });
    mainWindow.on('responsive', () => clearTimeout(frozenTimer));
    mainWindow.on('focus', () => { startupCache.at = 0; broadcast(); });
    // Windows is shutting down or restarting: let the window close.
    mainWindow.on('session-end', () => { quitting = true; });
    mainWindow.on('query-session-end', () => { quitting = true; });
    mainWindow.once('ready-to-show', () => {
        const hidden = process.argv.includes('--hidden') || store.settings.startMinimized;
        if (!hidden) mainWindow.show();
    });
    mainWindow.on('close', event => {
        if (quitting) return;
        if (store.settings.closeToTray) {
            event.preventDefault();
            mainWindow.hide();
        } else {
            // "Keep earning when the window is closed" is off: closing the window quits DropMiner.
            quitting = true;
            app.quit();
        }
    });
}

const windowReady = () => Boolean(mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed());

function showWindow(page) {
    if (!app.isReady() || !store) return;
    if (!mainWindow || mainWindow.isDestroyed()) createWindow();
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    if (page) {
        const send = () => { if (windowReady()) mainWindow.webContents.send('navigate', page); };
        if (mainWindow.webContents.isLoading()) mainWindow.webContents.once('did-finish-load', () => setTimeout(send, 300));
        else send();
    }
}

// Keeps Windows from going to sleep while an account is earning (Settings: Keep the PC awake).
let awakeBlocker = null;
function updateKeepAwake() {
    const earning = [...miners.values()].some(m => m.state.status === 'MINING' && !m.account.paused);
    const want = earning && store.settings.keepAwake !== false;
    try {
        if (want && awakeBlocker === null) {
            awakeBlocker = powerSaveBlocker.start('prevent-app-suspension');
            log.info('Keeping the PC awake while earning.');
        } else if (!want && awakeBlocker !== null) {
            powerSaveBlocker.stop(awakeBlocker);
            awakeBlocker = null;
        }
    } catch (error) {
        log.debug(`Keep awake: ${error.message}`);
    }
}

function applyLoginItem() {
    // Only the installed app can start with Windows (start.bat runs it through Node).
    if (!app.isPackaged) return;
    try {
        app.setLoginItemSettings({ openAtLogin: Boolean(store.settings.launchAtStartup), args: ['--hidden'] });
    } catch (error) {
        log.warn(`Could not change "Start with Windows": ${error.message}`);
    }
    startupCache.at = 0;
}

// What Windows will really do at login, not just what the switch says: the user (or a cleaner app)
// can turn DropMiner off in Windows' startup apps. Read at most every 30s, and again when the window
// comes back to the front (after fixing it in Windows Settings).
let startupCache = { at: 0, value: 'off' };
function startupStatus() {
    if (Date.now() - startupCache.at < 30000) return startupCache.value;
    let value = 'off';
    if (!app.isPackaged) value = 'dev';
    else if (store?.settings?.launchAtStartup) {
        try {
            const login = app.getLoginItemSettings({ args: ['--hidden'] });
            if (!login.openAtLogin) value = 'missing';
            else value = process.platform === 'win32' && login.executableWillLaunchAtLogin === false ? 'blocked' : 'ok';
        } catch {
            value = 'unknown';
        }
    }
    if (value !== startupCache.value && value === 'blocked') log.warn('Windows has turned DropMiner off in its startup apps, so it will not start with Windows.');
    startupCache = { at: Date.now(), value };
    return value;
}

function updateTray() {
    updateKeepAwake();
    if (!tray) return;
    const states = [...miners.values()].map(m => m.state);
    const mining = states.filter(s => s.status === 'MINING');
    const t = I18N.make(store.settings.language || 'en');
    const tip = mining.length
        ? t('DropMiner, earning on {list}', { list: mining.map(s => `${s.game} (${s.login})`).join(', ') })
        : t('DropMiner, not earning');
    tray.setToolTip(tip.slice(0, 127));
    if (trayLanguage !== t.lang) buildTrayMenu(t);
}

let trayLanguage = null;
function buildTrayMenu(t) {
    trayLanguage = t.lang;
    tray.setContextMenu(Menu.buildFromTemplate([
        { label: t('Open DropMiner'), click: () => showWindow() },
        { type: 'separator' },
        { label: t('Pause all accounts'), click: () => setAllPaused(true) },
        { label: t('Resume all accounts'), click: () => setAllPaused(false) },
        { type: 'separator' },
        { label: t('Quit'), click: () => { quitting = true; app.quit(); } }
    ]));
}

function createTray() {
    try {
        tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png')));
        tray.on('click', () => showWindow());
        updateTray();
    } catch (error) {
        // Without a tray icon there is no way back to a hidden window, so keep the window closable.
        log.warn(`No tray icon (${error.message}).`);
        tray = null;
        store.settings.closeToTray = false;
    }
}

function setAllPaused(paused) {
    for (const account of store.data.accounts) {
        account.paused = paused;
        miners.get(account.id)?.wake();
    }
    store.save();
    broadcast();
}

// ---------------------------------------------------------------------------------
function registerIpc() {
    ipcMain.handle('state', () => snapshot());
    ipcMain.handle('logs', () => logger.recent());

    ipcMain.handle('account:add', async (_event, platform, existingId) => {
        if (loginJob) throw new Error('A login is already in progress.');
        const existing = existingId ? store.account(existingId) : null;
        const job = { cancelled: false };
        loginJob = job;
        const onStep = step => { if (windowReady()) mainWindow.webContents.send('login-step', step); };
        if (platform !== 'twitch' && platform !== 'kick') throw new Error('Unknown platform.');
        try {
            const args = { existing, parent: undefined, onStep, isCancelled: () => job.cancelled, log: logger.scoped('login') };
            const result = platform === 'twitch' ? await loginTwitch(args) : await loginKick(args);
            if (!result?.login) throw new Error('The login did not finish. Try again.');
            const duplicate = store.data.accounts.find(a => a.platform === platform && a.login.toLowerCase() === result.login.toLowerCase() && a.id !== result.id);
            if (duplicate) throw new Error(`ALREADY_ADDED:${result.login}`);
            const account = {
                ...(existing || {}),
                id: result.id,
                platform,
                partition: result.partition,
                login: result.login,
                userId: result.userId,
                deviceId: result.deviceId,
                client: result.client || existing?.client,
                avatar: result.avatar || existing?.avatar || null,
                paused: existing?.paused || false,
                addedAt: existing?.addedAt || Date.now()
            };
            if (result.token) account.tokenEnc = store.encrypt(result.token);
            store.upsertAccount(account);
            notifier.clearProblems(account.id);
            startMiner(store.account(account.id));
            log.info(`Account ${platform}/${account.login} ${existing ? 'logged in again' : 'added'}.`);
            broadcast();
            return publicAccount(account);
        } finally {
            loginJob = null;
            onStep({ step: 'done' });
        }
    });

    ipcMain.handle('account:cancelLogin', () => { if (loginJob) loginJob.cancelled = true; });

    ipcMain.handle('account:remove', async (_event, id) => {
        const account = store.account(id);
        if (!account) return;
        stopMiner(id);
        store.removeAccount(id);
        if (account.partition) await session.fromPartition(account.partition).clearStorageData().catch(() => {});
        log.info(`Removed ${account.platform}/${account.login}.`);
        broadcast();
    });

    ipcMain.handle('account:pause', (_event, id, paused) => {
        const account = store.account(id);
        if (!account) return;
        account.paused = Boolean(paused);
        store.save();
        miners.get(id)?.wake();
        broadcast();
    });

    ipcMain.handle('app:startupSettings', () => {
        if (process.platform === 'win32') shell.openExternal('ms-settings:startupapps').catch(() => {});
    });

    ipcMain.handle('account:view', (_event, id, on) => miners.get(id)?.viewStream(Boolean(on)) || false);

    ipcMain.handle('account:claimReady', async (_event, id, campaignId) => {
        const miner = miners.get(id);
        if (!miner) return { claimed: 0, problems: [] };
        const result = await miner.claimReady(campaignId);
        broadcast();
        return result;
    });

    ipcMain.handle('account:refresh', (_event, id) => {
        const miner = miners.get(id);
        if (!miner) return;
        miner.lastDetails = 0; miner.lastInventory = 0; miner.lastCampaigns = 0; miner.lastProgress = 0;
        if (miner.connections) miner.connections.at = 0;
        miner.lastConnectionsTry = 0;
        miner.connectionsFails = 0;
        miner.noChannelUntil?.clear();
        miner.claimFails?.clear();
        miner.claimBlocked?.clear();
        miner.wake();
    });

    ipcMain.handle('game:add', (_event, name) => {
        if (!Store.gameKey(name)) throw new Error('Type a game name first.');
        const game = store.upsertGame(String(name).trim());
        for (const miner of miners.values()) miner.wake();
        catalogChanged();
        return game;
    });
    // Checks a typed game name against Twitch (needs one Twitch account). found: true/false/null (unknown).
    ipcMain.handle('game:lookup', async (_event, name) => {
        const miner = [...miners.values()].find(m => m.account.platform === 'twitch' && m.api?.gameSlug);
        if (!miner || !String(name || '').trim()) return { found: null };
        const slug = await miner.api.gameSlug(String(name).trim()).catch(() => undefined);
        return { found: slug === undefined ? null : Boolean(slug), slug: slug || null };
    });
    ipcMain.handle('game:update', (_event, key, patch) => {
        const game = store.game(key);
        if (!game || !patch || typeof patch !== 'object') return;
        const allowed = {};
        if ('mine' in patch) allowed.mine = Boolean(patch.mine);
        if ('notify' in patch) allowed.notify = Boolean(patch.notify);
        store.upsertGame(game.name, allowed);
        for (const miner of miners.values()) miner.wake();
        catalogChanged();
    });
    ipcMain.handle('game:remove', (_event, key) => {
        store.removeGame(key);
        for (const miner of miners.values()) miner.wake();
        broadcast();
    });
    ipcMain.handle('game:move', (_event, key, delta) => {
        store.moveGame(key, Math.sign(Number(delta) || 0));
        for (const miner of miners.values()) miner.wake();
        broadcast();
    });

    ipcMain.handle('settings:save', (_event, patch) => {
        patch = patch && typeof patch === 'object' ? patch : {};
        for (const [key, value] of Object.entries(patch)) {
            // Only known settings, and only with the right kind of value.
            if (!(key in store.settings) || typeof value !== typeof store.settings[key]) continue;
            if (key === 'language' && !I18N.LANGS.some(l => l.code === value)) continue;
            if (key === 'freeQuality' && !['off', 'good', 'great'].includes(value)) continue;
            store.settings[key] = typeof value === 'string' ? value.trim().slice(0, 500) : value;
        }
        store.save();
        if ('launchAtStartup' in patch) applyLoginItem();
        if ('keepAwake' in patch) updateKeepAwake();
        if ('autoClaim' in patch) for (const miner of miners.values()) miner.wake();
        if ('language' in patch) updateTray();
        if ('freebies' in patch && freebies) { if (store.settings.freebies) freebies.start(); else freebies.stop(); }
        broadcast();
        return store.settings;
    });

    // ---- your queue: pinned campaigns are earned first, in your order -----------------------------
    const queueChanged = () => {
        store.save();
        for (const miner of miners.values()) { miner.forcePlan = true; miner.wake(); }
        broadcast();
        return store.data.queue;
    };
    const queueKey = q => `${q.platform}:${q.campaignId}`;
    ipcMain.handle('queue:pin', (_event, platform, campaignId) => {
        platform = platform === 'kick' ? 'kick' : 'twitch';
        campaignId = String(campaignId || '');
        const queue = store.data.queue;
        const at = queue.findIndex(q => queueKey(q) === `${platform}:${campaignId}`);
        if (at >= 0) { queue.splice(at, 1); return queueChanged(); }
        const campaign = safeCatalog().find(c => c.platform === platform && c.id === campaignId);
        if (!campaign || queue.length >= 50) return queue;
        queue.push({ platform, campaignId, name: campaign.name, game: campaign.game?.name || '', endAt: campaign.endAt || null, addedAt: Date.now() });
        log.info(`Pinned "${campaign.name}" (${campaign.game?.name}) as #${queue.length} in your queue.`);
        return queueChanged();
    });
    ipcMain.handle('queue:move', (_event, key, delta) => {
        const queue = store.data.queue;
        const from = queue.findIndex(q => queueKey(q) === String(key));
        const to = from + (Number(delta) < 0 ? -1 : 1);
        if (from < 0 || to < 0 || to >= queue.length) return queue;
        [queue[from], queue[to]] = [queue[to], queue[from]];
        return queueChanged();
    });
    ipcMain.handle('queue:clear', () => { store.data.queue.length = 0; return queueChanged(); });

    ipcMain.handle('discord:test', () => notifier.testDiscord());

    // Free games & giveaways: DropMiner only opens the official page (or the launcher); the user claims it.
    ipcMain.handle('freebie:open', async (_event, id) => {
        const target = freebies?.openTarget(String(id), launchers());
        if (!target) return { ok: false };
        // openTarget only returns https pages, steam://store/<number>, the Epic launcher's product page
        // or the Microsoft Store page of a product id; anything else is refused here too.
        if (!/^(https:\/\/|steam:\/\/store\/\d+$|com\.epicgames\.launcher:\/\/store\/product\/[a-z0-9-]+$|ms-windows-store:\/\/pdp\/\?productid=[0-9A-Z]{12}$)/i.test(target)) return { ok: false };
        await shell.openExternal(target).catch(error => log.warn(`Could not open ${target}: ${error.message}`));
        freebies.mark(String(id), 'opened');
        return { ok: true, via: target.startsWith('steam://') ? 'steam' : target.startsWith('com.epicgames.launcher://') ? 'epic' : target.startsWith('ms-windows-store://') ? 'xbox' : 'web' };
    });
    ipcMain.handle('freebie:mark', (_event, id, what) => freebies?.mark(String(id), String(what)) || false);
    ipcMain.handle('freebies:refresh', () => freebies?.refresh({ force: true }).catch(error => log.warn(`Free games check failed: ${error.message}`)));
    ipcMain.handle('open:external', (_event, url) => {
        if (/^https:\/\/[^\s]+$/i.test(String(url))) shell.openExternal(String(url)).catch(() => {});
    });
    ipcMain.handle('open:data', () => shell.openPath(app.getPath('userData')));
    // Problems inside the window go to the log too, so "Save logs to a file" shows them.
    ipcMain.on('log:window', (_event, message) => logger.scoped('window').warn(String(message).slice(0, 2000)));

    // Saves the last two days of logs to a text file you pick (easy to send when something goes wrong).
    ipcMain.handle('update:check', () => updater.check({ manual: true }));
    ipcMain.handle('update:install', () => updater.install(() => { quitting = true; app.quit(); }));
    ipcMain.handle('logs:export', async () => {
        const desktop = app.getPath('desktop');
        const near = path.join(desktop, 'twitch drop');
        const folder = fs.existsSync(near) ? near : desktop;
        const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
            title: I18N.make(store.settings.language || 'en')('Save DropMiner logs'),
            defaultPath: path.join(folder, `DropMiner-logs-${new Date().toISOString().slice(0, 10)}.txt`),
            filters: [{ name: 'Text', extensions: ['txt'] }]
        });
        if (canceled || !filePath) return { ok: false };
        const parts = [];
        for (const file of logger.files().slice(-2)) {
            try {
                const text = fs.readFileSync(file, 'utf-8');
                parts.push(text.length > 8e6 ? text.slice(-8e6) : text); // the newest part of a huge day
            } catch { /* skip unreadable file */ }
        }
        const header = `DropMiner ${app.getVersion()} on Windows ${process.getSystemVersion?.() || ''}, ${store.data.accounts.length} account(s), ${store.data.games.length} game(s), language ${store.settings.language}\n\n`;
        const body = parts.join('\n') || logger.recent().map(e => `${new Date(e.t).toISOString()} [${e.level}] [${e.scope}] ${e.message}`).join('\n');
        fs.writeFileSync(filePath, header + body);
        return { ok: true, filePath };
    });
}

// ---------------------------------------------------------------------------------
app.on('second-instance', () => showWindow());
app.on('child-process-gone', (_event, details) => {
    if (details.type === 'GPU' || details.reason !== 'clean-exit') log.warn(`A ${details.type} process stopped (${details.reason}).`);
});

// Safety net: tag login windows; any other twitch.tv/kick.com window that becomes visible is hidden.
// The "watch the stream" window is tagged by the watcher (__streamView) because the user asked for it.
app.on('browser-window-created', (_event, win) => {
    win.on('show', () => {
        if (win === mainWindow || win.isDestroyed()) return;
        const url = win.webContents.getURL();
        const isLogin = /\/(login|activate)|kick\.com\/?$/i.test(url) || /Log in/i.test(win.getTitle());
        if (!isLogin && /twitch\.tv|kick\.com/i.test(url) && !win.__loginWindow && !win.__streamView) {
            log.warn(`Hid a stream window that tried to show (${url}).`);
            win.hide();
        }
    });
});

/**
 * The Chrome version to show websites. Chrome ships a new version about every 4 weeks (Chrome 143 came out on
 * 2 Dec 2025), so stay one behind the newest: always a real, current version, never older than DropMiner's own.
 */
function currentChromeMajor() {
    const own = Number(String(process.versions.chrome || '0').split('.')[0]) || 0;
    const estimate = 143 + Math.floor((Date.now() - Date.UTC(2025, 11, 2)) / (28 * 864e5)) - 1;
    return Math.max(own, estimate);
}

/** Browsers also send their version in "client hints" headers: make them match the version above. */
function matchClientHints(ses, major) {
    if (!ses || ses.__hintsMatched) return;
    ses.__hintsMatched = true;
    const brands = `"Chromium";v="${major}", "Google Chrome";v="${major}", "Not_A Brand";v="99"`;
    const full = `"Chromium";v="${major}.0.0.0", "Google Chrome";v="${major}.0.0.0", "Not_A Brand";v="99.0.0.0"`;
    ses.webRequest.onBeforeSendHeaders((details, callback) => {
        const headers = details.requestHeaders;
        for (const key of Object.keys(headers)) {
            const name = key.toLowerCase();
            if (name === 'sec-ch-ua') headers[key] = brands;
            else if (name === 'sec-ch-ua-full-version-list') headers[key] = full;
            else if (name === 'sec-ch-ua-full-version') headers[key] = `"${major}.0.0.0"`;
        }
        callback({ requestHeaders: headers });
    });
}

app.whenReady().then(() => {
    app.setAppUserModelId('dz.bunny.dropminer');
    // Look like a normal, current Chrome: Twitch/Kick/Google logins reject browsers that say "Electron",
    // and Twitch's player can refuse browsers it thinks are too old.
    const chromeMajor = currentChromeMajor();
    app.userAgentFallback = app.userAgentFallback
        .replace(/\s?(Electron|dropminer)\/\S+/gi, '')
        .replace(/Chrome\/[\d.]+/, `Chrome/${chromeMajor}.0.0.0`);
    matchClientHints(session.defaultSession, chromeMajor);
    app.on('session-created', ses => matchClientHints(ses, chromeMajor));
    // Logs also go into DropMiner\logs next to the app (when run from the folder), so they're easy to send.
    logger.init([path.join(app.getPath('userData'), 'logs'), ...(app.isPackaged ? [] : [path.join(__dirname, 'logs')])]);
    store = new Store({ log: logger.scoped('store') });
    if (store.problem) log.warn(store.problem);
    notifier = new Notifier({ store, log: logger.scoped('notify'), onNavigate: page => showWindow(page) });
    logger.bus.on('entry', entry => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('log', entry);
    });
    registerIpc();
    createWindow();
    createTray();
    store.settings.showWatchers = false;
    feed = new TwitchFeed({
        log: logger.scoped('feed'),
        onChange: campaigns => {
            // Let Twitch accounts load real details/progress for these campaigns too.
            for (const miner of miners.values()) {
                if (miner.account.platform === 'twitch') {
                    const fresh = campaigns.some(c => !(miner.feedCampaigns || []).some(old => old.id === c.id));
                    miner.feedIds = campaigns.map(c => c.id);
                    miner.feedCampaigns = campaigns;
                    if (miner.inventory) miner.rebuild();
                    if (fresh) { miner.forceDetails = true; miner.wake(); }
                }
            }
            catalogChanged();
        }
    });
    feed.start();
    updater = new Updater({ repo: PACKAGE.dropminer?.updateRepo, current: app.getVersion(), tempDir: app.getPath('temp'), log: logger.scoped('update') });
    updater.on('change', () => broadcast());
    updater.on('available', info => {
        const t = I18N.make(store.settings.language || 'en');
        notifier.desktop(t('DropMiner {version} is ready', { version: info.version }), t('Open Settings to see what changed and install it.'), null, 'settings');
    });
    updater.start();
    freebies = new Freebies({ store, log: logger.scoped('free'), notifier, onChange: () => broadcast() });
    if (store.settings.freebies) freebies.start();
    applyLoginItem();
    for (const account of store.data.accounts) {
        try {
            startMiner(account);
        } catch (error) {
            log.error(`Could not start ${account.platform}/${account.login}: ${error.message}`);
        }
    }
    log.info(`DropMiner v${app.getVersion()} started with ${store.data.accounts.length} account(s).`);
}).catch(error => {
    try { log.error(`Startup failed: ${error?.stack || error}`); } catch { /* ignore */ }
    dialog.showErrorBox('DropMiner could not start', `${error?.message || error}\n\nRestart your PC and try again. If it keeps happening, send the log file from %APPDATA%\\DropMiner\\logs.`);
    app.exit(1);
});

app.on('before-quit', () => {
    quitting = true;
    feed?.stop();
    freebies?.stop();
    for (const id of [...miners.keys()]) {
        try { stopMiner(id); } catch { /* closing anyway */ }
    }
    store?.flush();
});

app.on('window-all-closed', () => {
    // Keep running in the tray; quitting happens from the tray menu.
    if (quitting) app.quit();
});
