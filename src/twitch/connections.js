// Reads which game accounts are linked, from the account's own Twitch settings page
// (twitch.tv/settings/connections), in a hidden off-screen window that uses the account's
// logged-in browser profile. Linked connections are the ones with a "Disconnect" button.
const { BrowserWindow } = require('electron');
const { sleep, withTimeout } = require('../util');

// String.raw keeps every backslash exactly as written: a plain template literal would turn
// \b into a backspace and \/ into /, which broke this script before 2.7.1.
const EXTRACT = String.raw`
(() => {
    const textOf = el => (el.innerText || el.getAttribute('aria-label') || '').trim();
    const buttons = [...document.querySelectorAll('button, a[role="button"], [role="switch"]')];
    // English first; the other words cover Twitch shown in French, Arabic, Spanish, German, Portuguese and Italian.
    // A label may carry extra words ("Disconnect Battle.net"), so English matches on the first word.
    const isDisconnect = b => /^(disconnect|unlink)\b/i.test(textOf(b)) || /^(déconnecter|se déconnecter|dissocier|قطع الاتصال|إلغاء الربط|desconectar|trennen|verbindung trennen|disconnetti|scollega)$/i.test(textOf(b));
    const isConnect = b => /^(connect|link)\b/i.test(textOf(b)) || /^(connecter|se connecter|associer|اتصال|ربط|توصيل|conectar|verbinden|connetti|collega)$/i.test(textOf(b));
    // Newer layouts show a "Connected" label instead of a Disconnect button.
    const connectedLabels = [...document.querySelectorAll('main p, main span, main div')]
        .filter(el => !el.children.length && /^(connected|connecté|conectado|verbunden|connesso|متصل)$/i.test((el.innerText || '').trim()));
    const markers = [...buttons.filter(b => isDisconnect(b) || isConnect(b)), ...connectedLabels];
    const headings = new Set([...document.querySelectorAll('h1, h2')].map(h => (h.innerText || '').trim()).filter(Boolean));
    const rowName = el => {
        // Climb to the biggest ancestor that is still one connection: it stops before a parent that holds
        // another button or label, another logo, or the page title.
        let row = el;
        while (row.parentElement) {
            const parent = row.parentElement;
            if (parent === document.body || parent.tagName === 'MAIN' || parent.querySelector('h1')) break;
            if (markers.filter(m => parent.contains(m)).length > 1) break;
            if (parent.querySelectorAll('img').length > 1) break;
            row = parent;
        }
        const lines = (row.innerText || '').split('\n').map(s => s.trim())
            .filter(s => s && s.length < 60 && !headings.has(s)
                && !/^(disconnect|connect|unlink|link|manage|learn more|connected|déconnecter|se déconnecter|connecter|se connecter|connecté|gérer|dissocier|associer)$/i.test(s));
        return lines[0] || null;
    };
    const linked = [...new Set([...buttons.filter(isDisconnect), ...connectedLabels].map(rowName).filter(Boolean))];
    const notLinked = [...new Set(buttons.filter(isConnect).map(rowName).filter(Boolean))];
    const loggedOut = Boolean(document.querySelector('[data-a-target="login-button"]')) && !document.querySelector('[data-a-target="user-menu-toggle"]');
    const settingsLoaded = /connections|connexions|conexiones|verbindungen|conexões|connessioni|الاتصالات|الروابط/i.test(document.title + ' ' + (document.querySelector('main')?.innerText || '').slice(0, 2000))
        || /\/settings\/connections/.test(location.pathname);
    // A short description of the page, written to the log when reading fails (so the cause can be fixed).
    const diag = {
        title: document.title.slice(0, 60),
        path: location.pathname.slice(0, 60),
        buttons: buttons.length,
        texts: [...new Set(buttons.map(textOf).filter(t => t && t.length < 30))].slice(0, 14)
    };
    return { linked, notLinked, loggedOut, settingsLoaded, diag, complete: document.readyState === 'complete' };
})();
`;

// Twitch only draws connections as they scroll into view, and long lists hide the rest behind "Show more".
// Scrolls every scrolling area to the bottom and opens those lists, so linked accounts lower on the page count too.
const REVEAL = String.raw`
(() => {
    let opened = 0;
    const more = /^(show more|see more|see all|view all|load more|afficher plus|voir plus|tout afficher|mostrar más|ver más|mehr anzeigen|alle anzeigen|mostra altro|mostrar mais|ver mais|عرض المزيد|إظهار المزيد|عرض الكل)$/i;
    for (const b of document.querySelectorAll('button, a[role="button"]')) {
        const text = (b.innerText || b.getAttribute('aria-label') || '').trim();
        if (more.test(text) && !b.disabled) { b.click(); opened++; }
    }
    const areas = [document.scrollingElement, ...document.querySelectorAll('.simplebar-scroll-content, [data-simplebar] .simplebar-content-wrapper, main, main *')]
        .filter(el => el && el.scrollHeight > el.clientHeight + 20);
    for (const el of areas.slice(0, 30)) el.scrollTop = el.scrollHeight;
    return opened;
})();
`;

async function readTwitchConnections(partition) {
    const win = new BrowserWindow({
        show: false,
        width: 1200,
        height: 3000,
        skipTaskbar: true,
        focusable: false,
        webPreferences: { partition, offscreen: true, sandbox: true, contextIsolation: true, backgroundThrottling: false }
    });
    win.webContents.setAudioMuted(true);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('render-process-gone', () => { if (!win.isDestroyed()) win.destroy(); });
    try {
        await withTimeout(win.loadURL('https://www.twitch.tv/settings/connections'), 30000, 'Connections page').catch(() => {});
        let last = null;
        let stable = 0;
        let diag = null;
        let lastError = null;
        for (let i = 0; i < 40; i++) {
            await sleep(1000);
            if (win.isDestroyed()) return { ok: false };
            const opened = await withTimeout(win.webContents.executeJavaScript(REVEAL), 5000, 'Showing all connections').catch(() => 0);
            if (opened) { stable = 0; await sleep(800); }
            const result = await withTimeout(win.webContents.executeJavaScript(EXTRACT), 10000, 'Reading connections').catch(error => { lastError = error; return null; });
            if (!result) continue;
            diag = result.diag || diag;
            if (result.loggedOut) return { ok: false, loggedOut: true };
            const signature = JSON.stringify([result.linked, result.notLinked]);
            if (result.complete && result.settingsLoaded && (result.linked.length || result.notLinked.length)) {
                stable = signature === last ? stable + 1 : 0;
                last = signature;
                // Apps with no name show up as their Twitch ID ("x2nfeda4neu...:"): nothing to show or match.
                const named = list => list.filter(name => !/^[a-z0-9]{20,}:?$/i.test(name));
                if (stable >= 2) return { ok: true, linked: named(result.linked), notLinked: named(result.notLinked) };
            }
            // No buttons found at all: the page didn't load right or is in another layout. Don't guess "not linked".
            if (i > 25 && result.complete && result.settingsLoaded && !result.linked.length && !result.notLinked.length) return { ok: false, diag };
        }
        return { ok: false, diag, error: diag ? null : String(lastError?.message || lastError || '').slice(0, 160) || null };
    } finally {
        if (!win.isDestroyed()) win.destroy();
    }
}

// ---- matching a campaign to a connection ---------------------------------------------
const STOP = new Set(['games', 'game', 'studios', 'studio', 'entertainment', 'interactive', 'inc', 'ltd', 'limited', 'llc',
    'gmbh', 'corp', 'corporation', 'company', 'co', 'the', 'online', 'account', 'accounts', 'connect', 'twitch', 'drops',
    'official', 'app', 'www', 'com', 'net', 'org', 'pte', 'publishing', 'developments', 'technology', 'network']);

// Publisher names that show up under a different name on the connections page.
const ALIASES = [
    ['blizzard', 'battle.net', 'battlenet', 'blizzard entertainment'],
    ['epic games', 'epic', 'epicgames', 'fortnite', 'rocket league'],
    ['electronic arts', 'ea', 'ea app', 'ea sports'],
    ['riot games', 'riot', 'league of legends', 'valorant'],
    ['ubisoft', 'ubisoft connect', 'uplay'],
    ['activision', 'call of duty', 'activision blizzard'],
    ['cognosphere', 'hoyoverse', 'mihoyo', 'hoyolab'],
    ['level infinite', 'tencent', 'proxima beta'],
    ['wargaming', 'wargaming.net'],
    ['the pokemon company', 'pokemon', 'pokemon trainer club'],
    ['embark studios', 'embark', 'the finals', 'arc raiders'],
    ['digital extremes', 'warframe'],
    ['grinding gear games', 'path of exile'],
    ['pearl abyss', 'black desert'],
    ['ccp games', 'eve online', 'ccp'],
    ['sandbox interactive', 'albion online', 'albion']
];

const norm = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
const tokens = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .split(/[^a-z0-9]+/).filter(t => t.length >= 4 && !STOP.has(t));

function domainWord(url) {
    try {
        const parts = new URL(url).hostname.split('.');
        return parts.length >= 2 ? parts[parts.length - 2] : null;
    } catch {
        return null;
    }
}

/** Returns the name of the linked connection that belongs to this campaign, or null. */
function matchConnection(campaign, linkedNames) {
    const owner = campaign.owner || '';
    const game = campaign.game?.name || '';
    const domain = campaign.linkUrl && !/twitch\.tv/i.test(campaign.linkUrl) ? domainWord(campaign.linkUrl) : null;
    const candidates = [owner, game, domain].filter(Boolean);
    for (const name of linkedNames) {
        const n = norm(name);
        if (!n) continue;
        for (const candidate of candidates) {
            const c = norm(candidate);
            if ((c.length >= 4 && n.includes(c)) || (n.length >= 4 && c.includes(n))) return name;
        }
        for (const group of ALIASES) {
            const inGroup = value => group.some(alias => {
                const a = norm(alias);
                return a.length >= 2 && (norm(value) === a || (a.length >= 4 && norm(value).includes(a)));
            });
            if (inGroup(name) && candidates.some(inGroup)) return name;
        }
        const nameTokens = new Set(tokens(name));
        if (candidates.some(candidate => tokens(candidate).some(t => nameTokens.has(t)))) return name;
    }
    return null;
}

module.exports = { readTwitchConnections, matchConnection };
