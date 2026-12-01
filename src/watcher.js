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

const TWITCH_PREP = `
    try {
        localStorage.setItem('video-quality', JSON.stringify({ default: '160p30' }));
        localStorage.setItem('mature', 'true');
        localStorage.setItem('content-classification-labels-acknowledged', 'true');
        localStorage.setItem('video-muted', JSON.stringify({ default: false }));
        localStorage.setItem('volume', '0.5');
    } catch (e) {}
    true;
`;

// Shown in a window: let Twitch pick the quality (the hidden player is forced to the lowest one).
const TWITCH_PREP_VIEW = `
    try {
        localStorage.removeItem('video-quality');
        localStorage.setItem('mature', 'true');
        localStorage.setItem('content-classification-labels-acknowledged', 'true');
        localStorage.setItem('video-muted', JSON.stringify({ default: false }));
    } catch (e) {}
    true;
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
    return { state, offline, path, title: document.title, at: Date.now() };
})();
`;

class Watcher {
    constructor({ partition, platform, log, showWindow, label, icon, onViewChange }) {
        this.partition = partition;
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
            // Set the lowest player quality on the twitch.tv origin before the player starts.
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
