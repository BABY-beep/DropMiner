// Account login. You sign in on the real twitch.tv / kick.com page inside the app, in a
// browser profile that belongs only to that account (so you and your brother stay separate).
// DropMiner never sees or stores your password.
const { BrowserWindow, session } = require('electron');
const { sleep, randomHex } = require('./util');
const { TwitchApi, startDeviceFlow, pollDeviceFlow } = require('./twitch/gql');
const { KickApi } = require('./kick/api');

/** Opens a page in the login window. A page that redirects while loading is fine; no internet gets a clear message. */
async function open(win, url) {
    try {
        await win.loadURL(url);
    } catch (error) {
        if (win.isDestroyed()) throw new Error('Login cancelled');
        if (/ERR_ABORTED|\(-3\)/.test(error.message)) return;
        if (/ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_NETWORK|ERR_CONNECTION|ERR_TIMED_OUT|ERR_PROXY/.test(error.message)) {
            throw new Error('NO_INTERNET');
        }
        throw error;
    }
}

function loginWindow(partition, title, parent) {
    const win = new BrowserWindow({
        width: 520,
        height: 760,
        title,
        parent,
        autoHideMenuBar: true,
        backgroundColor: '#0e0e10',
        webPreferences: { partition, contextIsolation: true, nodeIntegration: false, sandbox: true }
    });
    win.__loginWindow = true;
    // Popups (e.g. "Log in with Google/Apple") open inside the same isolated profile.
    win.webContents.setWindowOpenHandler(() => ({
        action: 'allow',
        overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: { partition, sandbox: true } }
    }));
    return win;
}

async function waitForCookie(ses, name, domainRe, win, isCancelled) {
    const giveUp = Date.now() + 30 * 60 * 1000;
    while (true) {
        if (isCancelled() || win.isDestroyed()) throw new Error('Login cancelled');
        if (Date.now() > giveUp) throw new Error('The login took too long. Try again.');
        const cookies = await ses.cookies.get({ name });
        const cookie = cookies.find(item => domainRe.test(item.domain) && item.value);
        if (cookie) return cookie.value;
        await sleep(1000);
    }
}

/**
 * Twitch: 1) you log in on twitch.tv (used for the hidden player),
 *         2) you press "Activate" on twitch.tv/activate to approve DropMiner's API access.
 */
async function loginTwitch({ existing, parent, onStep, isCancelled }) {
    const id = existing?.id || randomHex(6);
    const partition = existing?.partition || `persist:acc-${id}`;
    const ses = session.fromPartition(partition);
    const win = loginWindow(partition, 'Log in to Twitch', parent);
    let closed = false;
    win.on('closed', () => { closed = true; });
    const cancelled = () => closed || isCancelled();
    try {
        onStep({ step: 'login', text: 'Log in to Twitch in the window that opened.' });
        await open(win, 'https://www.twitch.tv/login');
        await waitForCookie(ses, 'auth-token', /twitch\.tv$/i, win, cancelled);
        const loginCookie = (await ses.cookies.get({ name: 'login' })).find(c => /twitch\.tv$/i.test(c.domain))?.value;

        const deviceId = existing?.deviceId || randomHex(16);
        const flow = await startDeviceFlow(deviceId);
        onStep({ step: 'activate', code: flow.user_code, text: 'Now press “Activate”, then “Authorize” in the Twitch window.' });
        await open(win, `https://www.twitch.tv/activate?device-code=${encodeURIComponent(flow.user_code)}`);
        const token = await pollDeviceFlow(flow, deviceId, cancelled);

        const api = new TwitchApi({ token, deviceId, client: flow.client });
        const info = await api.validate();
        if (loginCookie && info.login && loginCookie.toLowerCase() !== info.login.toLowerCase()) {
            throw new Error(`You approved ${info.login} but the window is logged in as ${loginCookie}. Use the same account for both steps.`);
        }
        return {
            id,
            platform: 'twitch',
            partition,
            login: info.login,
            userId: info.user_id,
            deviceId,
            client: flow.client,
            token
        };
    } finally {
        if (!win.isDestroyed()) win.destroy();
    }
}

/** Kick: you log in on kick.com; the session cookie in this account's profile is used. */
async function loginKick({ existing, parent, onStep, isCancelled, log }) {
    const id = existing?.id || randomHex(6);
    const partition = existing?.partition || `persist:acc-${id}`;
    const ses = session.fromPartition(partition);
    const win = loginWindow(partition, 'Log in to Kick', parent);
    let api = null;
    let closed = false;
    win.on('closed', () => { closed = true; });
    const cancelled = () => closed || isCancelled();
    try {
        onStep({ step: 'login', text: 'Log in to Kick in the window that opened (click “Log In” at the top right).' });
        await open(win, 'https://kick.com/');
        api = new KickApi({ partition, log });
        while (true) {
            await waitForCookie(ses, 'session_token', /kick\.com$/i, win, cancelled);
            try {
                const user = await api.user();
                if (user.username) {
                    return { id, platform: 'kick', partition, login: user.username, userId: String(user.id || ''), avatar: user.avatar };
                }
            } catch (error) {
                log.debug(`Waiting for Kick login: ${error.message}`);
            }
            await sleep(2000);
        }
    } finally {
        api?.close();
        if (!win.isDestroyed()) win.destroy();
    }
}

module.exports = { loginTwitch, loginKick };
