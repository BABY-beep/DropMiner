// Plays a stream in a hidden, muted Chromium window that is signed in to the account.
// This is real viewing (the same as leaving a muted browser tab open), so Twitch/Kick count
// the watch time themselves; the app never fakes viewer events.
// The same player can be shown in a normal window with sound ("watch the stream"): it stays the one
// and only player, so Twitch never sees two streams at once for the account.
const { BrowserWindow, app } = require('electron');
const { withTimeout } = require('./util');

let quitting = false;
try { app?.on?.('before-quit', () => { quitting = true; }); } catch { /* tests */ }

const RECYCLE_MS = 6 * 3600 * 1000; // a fresh player page every 6 hours (Twitch's player slowly eats memory)

// Twitch changed how its player stores its settings (Dec 2026): the old-style values DropMiner used to write
// ("video-quality", "video-muted", "volume", ...) now crash the player ("An error occurred. Please try again.").
// So DropMiner removes them and lets Twitch keep its own settings. The hidden player is muted by the app itself.
const TWITCH_PREP = `
    try {
        for (const key of ['video-quality', 'video-muted', 'volume', 'mature', 'content-classification-labels-acknowledged']) {
            localStorage.removeItem(key);
        }
    } catch (e) {}
    true;
`;
const TWITCH_PREP_VIEW = TWITCH_PREP;

// Picks the lowest quality in Twitch's own player menu (the hidden player only, to save data).
// Done through the menu, like a person would, because Twitch no longer accepts a saved quality setting.
const TWITCH_LOW_QUALITY = `
(async () => {
    if (window.__dmLowDone) return 'done';
    window.__dmLowTries = (window.__dmLowTries || 0) + 1;
    if (window.__dmLowTries > 4) return 'gave-up';
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const button = document.querySelector('[data-a-target="player-settings-button"]');
    if (!button) return 'no-menu';
    button.click();
    await wait(350);
    const item = document.querySelector('[data-a-target="player-settings-menu-item-quality"]');
    if (!item) { button.click(); return 'no-quality'; }
    item.click();
    await wait(350);
    const options = [...document.querySelectorAll('[data-a-target="player-settings-submenu-quality-option"]')]
        .map(el => ({ el, input: el.querySelector('input'), text: (el.innerText || el.textContent || '').trim(), p: Number(((el.innerText || el.textContent || '').match(/(\\d{3,4})p/) || [])[1]) || 0 }))
        .filter(o => o.p > 0);
    if (!options.length) { button.click(); return 'no-options'; }
    const lowest = options.sort((a, b) => a.p - b.p)[0];
    const already = lowest.input ? lowest.input.checked : false;
    if (!already) (lowest.input || lowest.el).click();
    await wait(200);
    const stillOpen = document.querySelector('[data-a-target="player-settings-submenu-quality-option"]');
    if (stillOpen) button.click();
    window.__dmLowDone = true;
    return (already ? 'already ' : 'set ') + lowest.p + 'p';
})()
`;

// Clicks "start watching" / mature gates, declines optional cookies, keeps the video playing.
const KEEP_ALIVE = `
(() => {
    const clickText = (patterns, root = document) => {
        for (const button of root.querySelectorAll('button, [role="button"]')) {
            const text = (button.innerText || button.getAttribute('aria-label') || '').trim().toLowerCase();
            if (text && patterns.some(p => text === p || text.startsWith(p))) { button.click(); return true; }
        }
        return false;
    };
    const selectors = [
        '[data-a-target="content-classification-gate-overlay-start-watching-button"]',
        '[data-a-target="player-overlay-mature-accept"]',
        '[data-a-target="consent-banner-reject"]'
    ];
    for (const selector of selectors) document.querySelector(selector)?.click();
    clickText(['start watching', 'i understand', 'i am 18', "i'm 18", 'watch anyway', 'reject all', 'reject', 'decline', 'only necessary']);
    const video = document.querySelector('video');
    let state = 'no-video';
    if (video) {
        if (video.paused) video.play().catch(() => {});
        state = video.paused ? 'paused' : (video.readyState >= 2 ? 'playing' : 'buffering');
    }
    // Only the player's own offline screen counts (the sidebar also says "Offline" for followed channels).
    const offlineEl = document.querySelector('[data-a-target="player-overlay-offline"], .video-player [class*="offline"], [data-a-target="video-player"] [class*="offline"], [class*="channel-root__player"] [class*="offline"]');
    const offline = !video && /offline|is not live|not currently live/i.test(offlineEl?.innerText || '');
    const path = (location.pathname.split('/')[1] || '').toLowerCase();
    // Twitch's own player error screen ("An error occurred. Please try again. (Error #2000)").
    const errorEl = document.querySelector('[data-a-target="player-overlay-content-gate"], [data-a-target="player-error-overlay"], .content-overlay-gate, [class*="content-overlay-gate"]') || document.querySelector('[data-a-target="video-player"]');
    const errorText = (errorEl?.innerText || '').replace(/\\s+/g, ' ').trim();
    const playerError = /error occurred|error #?\\d+/i.test(errorText) ? (errorText.match(/#\\s?\\d+/) || [''])[0].replace(/\\s/g, '') || 'no code' : null;
    return { state, offline, path, playerError, title: document.title, at: Date.now() };
})();
`;

class Watcher {
    constructor({ partition, platform, log, showWindow, label, icon, onViewChange, lowQuality }) {
        this.partition = partition;
        this.lowQuality = lowQuality || (() => true);
        this.platform = platform;
        this.log = log;
        this.showWindow = showWindow;
        this.label = label || platform;
        this.icon = icon || null;
        this.onViewChange = onViewChange || null;
        this.visible = false;
        this.win = null;
        this.channel = null;
        this.timer = null;
        this.lastState = null;
        this.preparedQuality = false;
    }

    get active() { return Boolean(this.win && !this.win.isDestroyed() && this.channel); }

    _createWindow() {
        return this.visible ? this._createViewWindow() : this._createHiddenWindow();
    }

    viewTitle() { return `${this.channel || ''} \u00b7 ${this.label} \u00b7 DropMiner`; }

    /** A normal window with sound that the user can watch, move, resize or close. */
    _createViewWindow() {
        // Open over the DropMiner window (same screen), not wherever Windows puts new windows.
        const size = { width: 960, height: 600 };
        const near = this.anchor;
        const place = near ? {
            x: Math.round(near.x + (near.width - size.width) / 2),
            y: Math.round(near.y + Math.max(0, (near.height - size.height) / 2))
        } : {};
        const win = new BrowserWindow({
            ...size,
            ...place,
            minWidth: 480,
            minHeight: 300,
            show: false,
            title: this.viewTitle(),
            backgroundColor: '#0e0e10',
            autoHideMenuBar: true,
            ...(this.icon ? { icon: this.icon } : {}),
            webPreferences: {
                partition: this.partition,
                backgroundThrottling: false,
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
                autoplayPolicy: 'no-user-gesture-required'
            }
        });
        win.__streamView = true; // main.js hides stream pages that try to show, except this one
        win.setMenuBarVisibility?.(false);
        win.on('page-title-updated', event => event.preventDefault());
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        this._watchHealth(win);
        // 'close' only fires when the user closes it (destroy() skips it), so this tells the two apart.
        let closedByUser = false;
        win.on('close', () => { closedByUser = true; });
        win.on('closed', () => {
            if (this.win === win) this.win = null;
            if (!closedByUser || quitting || !this.visible) return;
            this.visible = false;
            this.preparedQuality = false;
            this.log.info('Stream window closed: back to hidden and muted, still earning.');
            this.onViewChange?.(false);
            if (this.channel) this._load().catch(() => {});
        });
        this.createdAt = Date.now();
        return win;
    }

    /** Crash and freeze recovery, the same for both kinds of window. */
    _watchHealth(win) {
        win.webContents.on('render-process-gone', (_event, details) => {
            // Reload after a crash, waiting longer each time so a page that keeps crashing can't spin.
            this.crashes = (this.crashes || 0) + 1;
            const wait = Math.min(10 * 60 * 1000, 3000 * 2 ** Math.min(this.crashes - 1, 8));
            this.log.warn(`Stream page crashed (${details?.reason || 'unknown'}), reloading in ${Math.round(wait / 1000)}s.`);
            const channel = this.channel;
            setTimeout(() => {
                if (!this.channel || this.channel !== channel) return;
                if (this.win === win && !win.isDestroyed()) win.destroy();
                this._load().catch(() => {});
            }, wait);
        });
        let frozen = null;
        win.webContents.on('unresponsive', () => {
            clearTimeout(frozen);
            frozen = setTimeout(() => {
                this.log.warn('Stream page froze, closing it (it reopens on the next check).');
                if (!win.isDestroyed()) win.destroy();
            }, 20000);
        });
        win.webContents.on('responsive', () => clearTimeout(frozen));
        if (this.platform === 'twitch') this._playerDiagnostics(win);
    }

    /**
     * Writes to the Logs exactly what Twitch's player answered when it fails: the video server's reply
     * (usher/ttvnw), the playback token answer, failed video requests and the player's own console errors.
     * Each page load reports at most a few lines.
     */
    _playerDiagnostics(win) {
        const wc = win.webContents;
        let budget = 0;
        wc.on('did-start-navigation', (_e, _url, _inPlace, isMain) => { if (isMain) budget = 8; });
        const report = text => {
            if (budget <= 0) return;
            budget--;
            this.log.debug(`Player check: ${String(text).replace(/\s+/g, ' ').slice(0, 400)}`);
        };
        wc.on('console-message', (...args) => {
            const details = args[0] && typeof args[0] === 'object' && 'message' in args[0] ? args[0] : { level: args[1], message: args[2] };
            const level = details.level;
            const message = String(details.message || '');
            const isError = level === 3 || level === 'error' || level === 2 || level === 'warning';
            // Twitch's player crashed on its own stored settings: wipe Twitch's site storage once (you stay
            // signed in, that's a cookie) and open the stream again.
            if (/error-boundary.*VideoPlayer|VideoPlayer.*unhandled exception/i.test(message) && !this._storageReset) {
                this._storageReset = true;
                this.log.warn('Twitch\'s player crashed on its saved settings: clearing them and reopening the stream.');
                wc.executeJavaScript('try { localStorage.clear(); sessionStorage.clear(); } catch (e) {} true;')
                    .catch(() => {})
                    .then(() => { if (!win.isDestroyed() && this.channel) return this.reload(); })
                    .catch(() => {});
            }
            // Normal player chatter and Twitch's own drop-progress widget (DropMiner doesn't use it) aren't problems.
            if (/playback-monitor|moving to buffered region|DropChannelCampaignsProgress/i.test(message)) return;
            if (isError && /player|playback|usher|ttvnw|manifest|hls|mediasource|media_err|error code|integrity|access.?token/i.test(message)) {
                report(`console: ${message}`);
            }
        });
        const dbg = wc.debugger;
        try { dbg.attach('1.3'); } catch { return; }
        const watched = url => /usher\.ttvnw\.net|\.ttvnw\.net|\.hls\.ttvnw|gql\.twitch\.tv|passport\.twitch\.tv|\.playlist\.live-video\.net/i.test(url);
        const pending = new Map();
        dbg.on('message', async (_event, method, params) => {
            try {
                if (method === 'Network.requestWillBeSent' && watched(params.request.url)) {
                    const body = params.request.postData || '';
                    pending.set(params.requestId, { url: params.request.url, token: /PlaybackAccessToken/.test(body) });
                } else if (method === 'Network.responseReceived') {
                    const req = pending.get(params.requestId);
                    if (!req) return;
                    req.status = params.response.status;
                } else if (method === 'Network.loadingFinished') {
                    const req = pending.get(params.requestId);
                    pending.delete(params.requestId);
                    if (!req) return;
                    const host = new URL(req.url).host + new URL(req.url).pathname.slice(0, 40);
                    if (req.status >= 400 || req.token) {
                        const { body } = await dbg.sendCommand('Network.getResponseBody', { requestId: params.requestId }).catch(() => ({ body: '' }));
                        if (req.token) {
                            if (/error|null/i.test(body) && !/"signature":"[0-9a-f]+"/i.test(body)) report(`playback token answer: ${body}`);
                            else if (/"value":"(\{.*?\})"/.test(body)) {
                                const value = body.match(/"value":"(\{.*?\})","signature"/);
                                const info = value ? value[1].replace(/\\"/g, '"') : '';
                                const flags = info.match(/"(authorization|forbidden|reason|restricted_bitrates|geoblock_reason|ci_gb)":[^,}]+/g);
                                if (flags && /forbidden":true|reason":"[^"]+"|geoblock_reason":"[^"]+"/.test(flags.join())) report(`playback token says: ${flags.join(', ')}`);
                            }
                        } else {
                            report(`${host} answered HTTP ${req.status}: ${body || '(empty)'}`);
                        }
                    }
                } else if (method === 'Network.loadingFailed') {
                    const req = pending.get(params.requestId);
                    pending.delete(params.requestId);
                    if (req && !params.canceled) report(`${new URL(req.url).host} failed: ${params.errorText}${params.blockedReason ? ` (blocked: ${params.blockedReason})` : ''}`);
                }
            } catch { /* never let diagnostics break the player */ }
        });
        dbg.sendCommand('Network.enable').catch(() => {});
    }

    _createHiddenWindow() {
        // Offscreen rendering means the page has no real window at all,
        // so it can never pop up, take focus or appear in the taskbar.
        const visible = false;
        const win = new BrowserWindow({
            width: 1280,
            height: 720,
            x: -32000,
            y: -32000,
            frame: false,
            transparent: true,
            opacity: 0,
            hasShadow: false,
            resizable: false,
            minimizable: false,
            alwaysOnTop: false,
            show: visible,
            title: `DropMiner watcher (${this.platform})`,
            skipTaskbar: !visible,
            focusable: visible,
            autoHideMenuBar: true,
            webPreferences: {
                offscreen: !visible,
                partition: this.partition,
                backgroundThrottling: false,
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
                autoplayPolicy: 'no-user-gesture-required'
            }
        });
        win.webContents.setAudioMuted(true);
        if (!visible) win.webContents.setFrameRate(1); // nothing is drawn on screen, save CPU/GPU
        win.setIgnoreMouseEvents(true);
        const forceHidden = reason => {
            if (win.isDestroyed()) return;
            if (win.isVisible() || win.isFullScreen()) {
                this.log.warn(`Stream window tried to appear (${reason}), hiding it again.`);
                if (win.isFullScreen()) win.setFullScreen(false);
                win.setPosition(-32000, -32000);
                win.hide();
            }
        };
        win.on('show', () => forceHidden('show'));
        win.on('focus', () => forceHidden('focus'));
        win.on('restore', () => forceHidden('restore'));
        win.webContents.on('enter-html-full-screen', () => forceHidden('fullscreen'));
        const guard = setInterval(() => forceHidden('check'), 1500);
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        this._watchHealth(win);
        win.on('closed', () => {
            clearInterval(guard);
            if (this.win === win) this.win = null;
        });
        this.createdAt = Date.now();
        return win;
    }

    /**
     * Shows the player in a normal window with sound, or hides it again. Offscreen rendering can't be
     * switched on an open window, so the page reopens (a few seconds; the watch time keeps counting).
     */
    setVisible(on) {
        on = Boolean(on);
        if (on && !this.channel) return false;
        if (on === this.visible) {
            if (on && this.win && !this.win.isDestroyed()) {
                if (this.win.isMinimized?.()) this.win.restore();
                this.win.show(); this.win.focus();
            }
            return true;
        }
        this.visible = on;
        this.preparedQuality = false;
        // The user just clicked in DropMiner, so that is the focused window to open next to.
        if (on) { try { this.anchor = BrowserWindow.getFocusedWindow?.()?.getBounds?.() || null; } catch { this.anchor = null; } }
        this.log.info(on ? `Showing ${this.channel} in a window.` : 'Stream window hidden again, still earning.');
        const old = this.win;
        this.win = null;
        if (old && !old.isDestroyed()) old.destroy();
        this.onViewChange?.(on);
        if (this.channel) this._load().catch(error => this.log.warn(`Could not open ${this.channel}: ${error.message}`));
        return true;
    }

    /** Opens the same stream again in a fresh player (what pause + continue does by hand). */
    async reload() {
        if (!this.channel || !this.win || this.win.isDestroyed()) return;
        this.lastState = null;
        this._noVideoSince = null;
        await withTimeout(this.win.loadURL(this.url(this.channel)), 45000, 'Reload').catch(() => {});
    }

    url(channel) {
        return this.platform === 'twitch'
            ? `https://www.twitch.tv/${encodeURIComponent(channel)}`
            : `https://kick.com/${encodeURIComponent(channel)}`;
    }

    async _load() {
        if (!this.win || this.win.isDestroyed()) this.win = this._createWindow();
        const win = this.win;
        if (this.platform === 'twitch' && !this.preparedQuality) {
            // Clean up old player settings on the twitch.tv origin before the player starts.
            await withTimeout(win.loadURL('https://www.twitch.tv/robots.txt'), 30000, 'Opening Twitch').catch(() => {});
            if (win.isDestroyed()) return;
            await withTimeout(win.webContents.executeJavaScript(this.visible ? TWITCH_PREP_VIEW : TWITCH_PREP), 10000, 'Player setup').catch(() => {});
            this.preparedQuality = true;
        }
        if (win.isDestroyed() || !this.channel) return;
        if (this.visible) {
            win.setTitle(this.viewTitle());
            if (!win.isVisible()) { win.show(); win.moveTop?.(); win.focus?.(); }
        }
        // A page that redirects while loading reports "aborted"; that's fine, the player still opens.
        await withTimeout(win.loadURL(this.url(this.channel)), 45000, 'Opening the stream').catch(error => {
            if (!/ERR_ABORTED|\(-3\)|took too long/.test(error.message)) throw error;
        });
    }

    async watch(channel) {
        if (this.channel === channel && this.active) return;
        this.channel = channel;
        this.crashes = 0;
        this.log.info(`Watching ${this.platform}/${channel}`);
        try {
            await this._load();
        } catch (error) {
            this.log.warn(`Could not open ${channel}: ${error.message}`);
        }
        if (this.channel !== channel) return; // stopped while opening
        clearInterval(this.timer);
        this.timer = setInterval(() => this.keepAlive(), 30000);
        setTimeout(() => this.keepAlive(), 8000);
    }

    async keepAlive() {
        if (this.channel && (!this.win || this.win.isDestroyed())) {
            // The page was closed after a freeze or crash: open it again.
            await this._load().catch(() => {});
            return null;
        }
        if (!this.active || this.checking) return null;
        if (!this.visible && Date.now() - (this.createdAt || 0) > RECYCLE_MS) {
            this.log.info('Refreshing the stream page (every 6 hours).');
            this.win.destroy();
            await this._load().catch(() => {});
            return null;
        }
        this.checking = true;
        try {
            this.lastState = await withTimeout(this.win.webContents.executeJavaScript(KEEP_ALIVE), 15000, 'Player check');
            const path = this.lastState?.path || '';
            if (this.visible && path && path !== String(this.channel).toLowerCase()) {
                // Clicked around in the window: go back, only the mining channel earns the drops.
                this.log.info(`The stream window moved to ${path}, going back to ${this.channel} so the drops keep counting.`);
                this.lastState = null;
                await withTimeout(this.win.loadURL(this.url(this.channel)), 45000, 'Back to the stream').catch(() => {});
                return null;
            }
            if (this.platform === 'twitch' && !this.visible && this.lowQuality() && this.lastState?.state === 'playing') {
                const done = await withTimeout(this.win.webContents.executeJavaScript(TWITCH_LOW_QUALITY), 8000, 'Quality').catch(() => null);
                if (typeof done === 'string' && /^(set|already) /.test(done) && done !== this._lastQuality) {
                    this._lastQuality = done;
                    this.log.debug(`Hidden stream quality: ${done.replace(/^\w+ /, '')} (saves data).`);
                }
            }
            const err = this.lastState.playerError;
            if (err && err !== this._lastPlayerError) {
                const why = /2000/.test(err) ? 'a network problem between your PC and Twitch, often a VPN such as Cloudflare WARP'
                    : /1000|3000|4000/.test(err) ? 'the player could not load or play the video'
                    : 'Twitch refused to play the stream for this account or connection';
                this.log.warn(`Twitch's player shows an error (${err}): ${why}. If it keeps happening, turn off any VPN and check that this account can play streams on twitch.tv.`);
            }
            this._lastPlayerError = err || null;
            if (this.lastState.state === 'no-video' && this._noVideoSince && Date.now() - this._noVideoSince > 120000) {
                this.log.warn('Player did not start, reloading the page.');
                this._noVideoSince = null;
                await withTimeout(this.win.loadURL(this.url(this.channel)), 45000, 'Reload').catch(() => {});
            } else if (this.lastState.state === 'no-video') {
                this._noVideoSince = this._noVideoSince || Date.now();
            } else {
                this._noVideoSince = null;
            }
        } catch {
            this.lastState = null;
        } finally {
            this.checking = false;
        }
        return this.lastState;
    }

    stop() {
        clearInterval(this.timer);
        this.timer = null;
        if (this.channel) this.log.info(`Stopped watching ${this.platform}/${this.channel}`);
        this.channel = null;
        if (this.visible) {
            this.visible = false;
            this.preparedQuality = false;
            this.onViewChange?.(false);
        }
        if (this.win && !this.win.isDestroyed()) this.win.destroy();
        this.win = null;
    }
}

module.exports = { Watcher };
