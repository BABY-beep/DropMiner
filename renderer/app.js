/* global api, icon */
'use strict';

const APP_VERSION = '2.7';
let t = window.I18N.make('en');
const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const content = $('#content');
const drawerEl = $('#drawer');

let state = null;
let page = 'home';
let logs = [];
let lastHtml = '';
let lastDrawerHtml = '';
let lastClaimSeen = null;   // newest claim time already shown
let freshSince = null;      // claims newer than this get the one-time shine
const grownTracks = new Set();
const ui = {
    search: '', platform: 'all',
    dropsSearch: '', dropsPlatform: 'all', dropsSort: 'ending', drawerKey: null,
    invSearch: '', invAccount: 'all',
    logLevel: 'all', suggest: [], suggestIndex: 0, showWebhook: false,
    giveType: 'all', freeShowFiltered: false, freeShowHidden: false, freeSteps: new Set()
};

// ---- helpers -----------------------------------------------------------------------
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const gameKey = name => String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const platName = platform => (platform === 'kick' ? 'Kick' : 'Twitch');
const plat = platform => `<span class="plat ${platform}">${platName(platform)}</span>`;
const plural = (n, noun) => t.n(n, noun);
const boxArt = name => `https://static-cdn.jtvnw.net/ttv-boxart/${encodeURIComponent(name)}-144x192.jpg`;
const bigArt = url => String(url || '').replace('-144x192.', '-285x380.').replace('{width}x{height}', '285x380');
const isLive = (c, now = Date.now()) => c.status === 'ACTIVE' && (!c.endAt || c.endAt > now) && (!c.startAt || c.startAt <= now);

const brokenImages = new Set();
function img(url, cls = '', fallback = 'gift') {
    if (url && brokenImages.has(url)) url = null;
    const fb = fallback === 'game' ? 'games' : fallback;
    return url && /^https:\/\//.test(url)
        ? `<img class="${cls}" src="${esc(url)}" alt="" loading="lazy" referrerpolicy="no-referrer" data-fb="${fb}">`
        : `<span class="ph ${cls}">${icon(fb)}</span>`;
}
const slot = (url, cls = '', claimed = false) => `<span class="slot ${cls}">${img(url, '', 'gift')}${claimed ? `<span class="seal">${icon('check')}</span>` : ''}</span>`;

function dur(ms) {
    ms = Math.max(0, ms);
    const m = Math.floor(ms / 60000), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
    if (d) return `${t.unit('d', d)} ${t.unit('h', h)}`;
    if (h) return `${t.unit('h', h)} ${t.unit('m', mm)}`;
    if (m) return t.unit('min', mm);
    return t.unit('s', Math.round(ms / 1000));
}
function minutesText(min) {
    min = Math.max(0, Math.round(min || 0));
    const h = Math.floor(min / 60), m = min % 60;
    if (!h) return t.unit('min', m);
    return m ? `${t.unit('h', h)} ${t.unit('m', m)}` : t.unit('h', h);
}
function ago(time) {
    if (!time) return t('not yet');
    const s = Math.max(0, Math.round((Date.now() - time) / 1000));
    if (s < 5) return t('just now');
    if (s < 60) return t('{time} ago', { time: t.unit('s', s) });
    if (s < 3600) return t('{time} ago', { time: t.unit('min', Math.floor(s / 60)) });
    if (s < 86400) return t('{time} ago', { time: t.unit('h', Math.floor(s / 3600)) });
    return t('{time} ago', { time: t.unit('d', Math.floor(s / 86400)) });
}
const dateText = time => (time ? new Date(time).toLocaleDateString(t.locale, { day: 'numeric', month: 'short' }) : '');

function toast(text, kind = 'ok') {
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.innerHTML = `${icon(kind === 'err' ? 'alertCircle' : kind === 'claim' ? 'gem' : 'checkCircle')}<span>${esc(text)}</span>`;
    $('#toasts').appendChild(el);
    setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 300); }, kind === 'err' ? 6000 : 4200);
}
/** A reward was claimed: a small celebration with its picture. */
function celebrate(c) {
    const el = document.createElement('div');
    el.className = 'toast claim reward-toast';
    const sparks = Array.from({ length: 12 }, (_, i) => `<i style="--a:${i * 30}deg;--d:${(i % 4) * 45}ms"></i>`).join('');
    el.innerHTML = `<span class="burst" aria-hidden="true">${sparks}</span>${slot(c.image, 'md is-claimed', true)}
        <div class="reward-toast-text"><small>${t('Reward claimed')}</small><b>${esc(c.reward)}</b><span>${esc(c.game || '')}</span><span class="reward-toast-who">${plat(c.platform)}${esc(c.login || '')}</span></div>`;
    $('#toasts').appendChild(el);
    setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 300); }, 6500);
}
const skeletonTiles = n => `<div class="tiles" aria-hidden="true">${Array.from({ length: n }, () => `<article class="tile skel"><div class="tile-art sk"></div>
    <div class="tile-info"><span class="sk sk-line w70"></span><span class="sk sk-line w45"></span><span class="sk-row"><span class="sk sk-dot"></span><span class="sk sk-dot"></span><span class="sk sk-dot"></span></span><span class="sk sk-btn"></span></div></article>`).join('')}</div>`;

/** Turns a background error into a short message in the user's language (null = say nothing). */
function errorText(error) {
    const raw = String(error?.message || error || '').replace(/^Error invoking remote method '[^']+': (Error: )?/, '').trim();
    if (/^Login cancelled/.test(raw)) return null;
    const added = raw.match(/^ALREADY_ADDED:(.+)$/);
    if (added) return t('{login} is already added.', { login: added[1] });
    if (/NO_INTERNET|fetch failed|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ENOTFOUND|ETIMEDOUT|ECONNRESET|took too long/i.test(raw)) return t('No internet connection. Check it and try again.');
    if (/^Twitch device login failed/.test(raw)) return t('Twitch didn’t accept the login request. Wait a minute and try again.');
    return t(raw);
}

async function run(promise, okText) {
    try {
        const result = await promise;
        if (okText) toast(okText);
        return result;
    } catch (error) {
        const text = errorText(error);
        if (text) toast(text, 'err');
        return null;
    }
}

/** Something went wrong inside the window: tell the log (so it can be fixed) and keep going. */
let lastReported = '';
function report(message) {
    const text = String(message || '').slice(0, 1500);
    if (!text || text === lastReported) return;
    lastReported = text;
    try { api.reportError?.(text); } catch { /* nothing else to do */ }
}
window.addEventListener('error', event => { if (event.error) report(event.error.stack || event.message); });
window.addEventListener('unhandledrejection', event => report(event.reason?.stack || event.reason));

const minedKeys = () => new Set(state.games.filter(g => g.mine).map(g => g.key));
const notifyKeys = () => new Set(state.games.filter(g => g.notify).map(g => g.key));
const gameArt = name => {
    const key = gameKey(name);
    return state.catalog.find(c => gameKey(c.game.name) === key && c.game.image)?.game.image || boxArt(name);
};

function rewardDone(campaign, reward) {
    if (reward.owned) return 'owned';
    if (reward.claimed) return 'claimed';
    for (const a of campaign.accounts || []) if (a.done?.[reward.id]) return a.done[reward.id];
    return null;
}
const allDone = campaigns => {
    const states = campaigns.flatMap(c => c.rewards.map(r => rewardDone(c, r)));
    if (!states.length || !states.every(Boolean)) return false;
    return states.every(st => st === 'claimed') ? 'claimed' : 'owned';
};
const autoClaim = () => state.settings.autoClaim !== false;

/** One link status for a set of campaigns, using Twitch's own answer and the connections page. */
function linkInfo(campaigns) {
    const entries = [];
    for (const c of campaigns) {
        const accounts = c.accounts || [];
        if (accounts.length) {
            for (const a of accounts) {
                const exact = typeof a.connected === 'boolean' ? (a.connected ? 'yes' : 'no') : null;
                entries.push({ login: a.login, platform: c.platform, state: a.link?.state || exact || 'unknown', via: a.link?.via });
            }
        } else {
            entries.push({ login: '', platform: c.platform, state: c.linkGuess?.state || (c.linkUrl ? 'unknown' : 'yes'), via: c.linkGuess?.via || (c.linkUrl ? null : 'none-needed') });
        }
    }
    const linkUrl = campaigns.find(c => c.linkUrl)?.linkUrl || null;
    const yes = entries.filter(e => e.state === 'yes');
    const no = entries.filter(e => e.state === 'no');
    const named = yes.map(e => e.via).find(v => v && !['twitch', 'kick', 'none-needed', 'connections'].includes(v));
    if (no.length) {
        const exact = no.some(e => e.via === 'twitch' || e.via === 'kick');
        const who = [...new Set(no.map(e => e.login).filter(Boolean))];
        const text = exact ? t('Not linked') : t('No linked account found');
        return { state: 'no', text: yes.length && who.length ? t('{text} for {who}', { text, who: who.join(', ') }) : text, linkUrl, exact };
    }
    if (yes.length) {
        if (yes.every(e => e.via === 'none-needed')) return { state: 'yes', text: t('No linking needed'), linkUrl };
        return { state: 'yes', text: named ? t('Linked with {name}', { name: named }) : t('Account linked'), linkUrl };
    }
    const kickOnly = entries.every(e => e.platform === 'kick');
    return { state: 'unknown', text: kickOnly ? t('Kick doesn’t report linking') : t('Checking your Twitch connections'), linkUrl };
}
function linkMini(l) {
    const ic = l.state === 'yes' ? 'link' : l.state === 'no' ? 'unlink' : 'progress';
    return `<span class="link-mini ${l.state}" title="${esc(l.text)}">${icon(ic)}<span>${esc(l.text)}</span></span>`;
}

function mineButton(name, mined, done, size = 'sm') {
    if (!mined) return `<button class="btn ${size} gold" data-act="toggle-mine" data-game="${esc(name)}">${icon('plus')}${t('Add')}</button>`;
    const label = done === 'claimed' ? t('All claimed') : done ? t('Nothing left') : t('btn|Mining');
    const tip = done === 'owned' ? t('Every reward here is claimed or already in your inventory.') : t('Click to stop mining {name}', { name });
    return `<button class="btn ${size} is-on" data-act="toggle-mine" data-game="${esc(name)}" title="${esc(tip)}">${icon(done ? 'checkCircle' : 'mining')}${label}</button>`;
}
function bellButton(name, on, labeled = false) {
    if (labeled) return `<button class="btn ${on ? 'is-on' : ''}" data-act="toggle-notify" data-game="${esc(name)}" aria-pressed="${on}">${icon(on ? 'bellRing' : 'bell')}${on ? t('Notifying you') : t('Notify me')}</button>`;
    return `<button class="icon-btn ${on ? 'is-on' : ''}" data-act="toggle-notify" data-game="${esc(name)}" aria-pressed="${on}" title="${on ? t('You’ll be notified about new drops') : t('Notify me about new drops')}">${icon(on ? 'bellRing' : 'bell')}</button>`;
}
const mi = (ic, html, cls = '') => `<span class="${cls}">${icon(ic)}<span>${html}</span></span>`;
const avatar = (a, size = '') => {
    const initial = esc((a.login || '?')[0].toUpperCase());
    const inner = a.avatar && /^https:\/\//.test(a.avatar) ? `<img src="${esc(a.avatar)}" alt="" referrerpolicy="no-referrer" data-fb="initial">` : initial;
    return `<span class="avatar ${a.platform} ${size}" data-initial="${initial}">${inner}</span>`;
};
function statusPill(status, paused) {
    const map = {
        MINING: ['earning', 'Earning'], IDLE: ['idle', 'Idle'], PAUSED: ['paused', 'Paused'],
        LOGIN_REQUIRED: ['alert', 'Log in needed'], ERROR: ['alert', 'Problem'], STARTING: ['idle', 'Starting']
    };
    const [cls, text] = paused ? map.PAUSED : (map[status] || map.STARTING);
    return `<span class="status ${cls}"><i></i>${t(text)}</span>`;
}
const notice = (kind, html, action = '') => `<div class="notice ${kind}">${icon(kind === 'flare' ? 'alertCircle' : kind === 'ember' ? 'alert' : 'info')}<div class="notice-text">${html}</div>${action}</div>`;
const empty = (ic, title, text, actions = '') => `<div class="empty">${icon(ic)}<h3>${title}</h3><p>${text}</p>${actions ? `<div class="empty-actions">${actions}</div>` : ''}</div>`;
const pageHead = (title, lede, actions = '') => `<header class="page-head"><div class="page-head-text"><h1 class="page-title">${title}</h1>${lede ? `<p class="lede">${lede}</p>` : ''}</div>${actions ? `<div class="page-head-actions">${actions}</div>` : ''}</header>`;
const searchBox = (id, value, placeholder) => `<label class="search">${icon('search')}<input id="${id}" type="search" autocomplete="off" spellcheck="false" placeholder="${placeholder}" value="${esc(value)}"></label>`;
const seg = (act, value, options) => `<div class="seg" role="group">${options.map(([v, label, count]) => `<button data-act="${act}" data-v="${v}" class="${value === v ? 'is-on' : ''}" aria-pressed="${value === v}">${label}${count != null ? ` <em>${count}</em>` : ''}</button>`).join('')}</div>`;

/** Groups live campaigns by game. */
function groupGames(campaigns) {
    const groups = new Map();
    for (const c of campaigns) {
        const key = gameKey(c.game.name);
        const g = groups.get(key) || { key, name: c.game.name, art: null, campaigns: [], twitch: 0, kick: 0, endsAt: Infinity, rewards: 0 };
        g.campaigns.push(c);
        g[c.platform] += 1;
        g.rewards += c.rewards.length;
        if (c.endAt) g.endsAt = Math.min(g.endsAt, c.endAt);
        if (!g.art && c.game.image) g.art = c.game.image;
        groups.set(key, g);
    }
    return [...groups.values()];
}

// ---- reward preview (click any reward picture) ------------------------------------------
/** data-* attributes that let a reward picture open the big preview. */
function pv(d) {
    const parts = {
        pv: '1', 'pv-img': d.image, 'pv-name': d.name, 'pv-game': d.game, 'pv-camp': d.campaign, 'pv-plat': d.platform,
        'pv-state': d.state, 'pv-cur': d.current, 'pv-req': d.required, 'pv-rep': d.repeatable == null ? '' : d.repeatable ? '1' : '0',
        'pv-end': d.endsAt, 'pv-at': d.at, 'pv-who': d.login
    };
    return `tabindex="0" ${Object.entries(parts).filter(([, v]) => v != null && v !== '').map(([k, v]) => `data-${k}="${esc(v)}"`).join(' ')}`;
}
const rewardState = (done, ready, current) => (done === 'owned' ? 'owned' : done ? 'claimed' : ready ? 'ready' : current ? 'progress' : 'locked');

let preview = null; // { items, index }
function openPreview(el) {
    const group = el.closest('[data-pv-group]') || el.parentElement;
    const els = [...group.querySelectorAll('[data-pv]')];
    preview = { items: els.map(e => ({ ...e.dataset })), index: Math.max(0, els.indexOf(el)), back: el };
    renderPreview(true);
}
function closePreview() {
    if (!preview) return;
    const back = preview.back;
    preview = null;
    const box = $('#preview');
    if (box) { box.classList.add('is-closing'); setTimeout(() => box.remove(), 170); }
    if (back?.isConnected) back.focus({ preventScroll: true });
}
function stepPreview(delta) {
    if (!preview || preview.items.length < 2) return;
    preview.index = (preview.index + delta + preview.items.length) % preview.items.length;
    renderPreview(false, delta);
}
function renderPreview(opening, delta = 0) {
    let box = $('#preview');
    if (!box) {
        box = document.createElement('div');
        box.id = 'preview';
        box.className = 'pv';
        document.body.appendChild(box);
    }
    const d = preview.items[preview.index];
    const cur = Math.round(Number(d.pvCur || 0)), req = Number(d.pvReq || 0);
    const st = d.pvState || 'locked';
    const pct = req ? Math.min(100, (cur / req) * 100) : (st === 'claimed' || st === 'owned' ? 100 : 0);
    const [stIcon, stText] = {
        claimed: ['checkCircle', t('Claimed')],
        owned: ['checkCircle', t('Already owned')],
        ready: ['gift', autoClaim() ? t('Claiming') : t('Ready to claim')],
        progress: ['hourglass', t('{time} left', { time: minutesText(req - cur) })],
        locked: ['clock', t('{time} to watch', { time: minutesText(req) })]
    }[st] || ['gift', ''];
    const chips = [];
    if (d.pvRep === '1') chips.push(['refresh', t('Repeatable: can be earned again in new campaigns')]);
    if (d.pvRep === '0') chips.push(['gem', t('One-time item: skipped if you already own it')]);
    if (d.pvEnd && st !== 'claimed' && st !== 'owned') chips.push(['fire', t('Campaign ends in {time}', { time: `<span data-left="${esc(d.pvEnd)}"></span>` })]);
    if (d.pvAt) chips.push(['calendar', t('Claimed {date}', { date: dateText(Number(d.pvAt)) })]);
    if (d.pvWho) chips.push(['account', esc(d.pvWho)]);
    const n = preview.items.length;
    box.innerHTML = `<div class="pv-scrim" data-pv-close></div>
        <div class="pv-card ${esc(d.pvPlat || 'twitch')} ${opening ? 'is-opening' : ''}" role="dialog" aria-modal="true" aria-label="${esc(d.pvName)}">
            <button class="icon-btn pv-close" data-pv-close title="${t('Close')}">${icon('close')}</button>
            <div class="pv-stage ${st}">
                <div class="pv-glow" style="--img:url('${esc(d.pvImg || '')}')"></div>
                <div class="pv-pic ${delta ? (delta > 0 ? 'from-right' : 'from-left') : ''}">${img(d.pvImg, 'pv-img', 'gift')}</div>
                ${st === 'claimed' || st === 'owned' ? `<span class="pv-seal">${icon('check')}</span>` : ''}
            </div>
            <div class="pv-info">
                <div class="pv-kicker">${d.pvPlat ? plat(d.pvPlat) : ''}<span>${esc(d.pvGame || '')}</span></div>
                <h2 class="pv-name">${esc(d.pvName)}</h2>
                ${d.pvCamp ? `<p class="pv-camp">${esc(d.pvCamp)}</p>` : ''}
                <div class="pv-state ${st}">${icon(stIcon)}<b>${stText}</b></div>
                ${req ? `<div class="pv-progress"><div class="pv-bar"><i style="width:${pct.toFixed(1)}%"></i></div>
                    <span>${t('{current} of {required}', { current: minutesText(Math.min(cur, req)), required: minutesText(req) })}</span></div>` : ''}
                ${chips.length ? `<ul class="pv-chips">${chips.map(([ic, html]) => `<li>${icon(ic)}<span>${html}</span></li>`).join('')}</ul>` : ''}
                ${n > 1 ? `<div class="pv-nav"><button class="icon-btn" data-pv-step="-1" title="${t('Previous')}">${icon(t.dir === 'rtl' ? 'right' : 'left')}</button>
                    <span class="pv-count" dir="ltr">${preview.index + 1} / ${n}</span>
                    <button class="icon-btn" data-pv-step="1" title="${t('Next')}">${icon(t.dir === 'rtl' ? 'left' : 'right')}</button></div>` : ''}
            </div>
        </div>`;
    tick();
    if (opening) box.querySelector('.pv-close')?.focus({ preventScroll: true });
}

// ---- reward track (Mining page) ------------------------------------------------------
function trackPosition(rewards, watched) {
    const n = rewards.length;
    let previous = 0;
    for (let i = 0; i < n; i++) {
        const required = rewards[i].required || 0;
        if (watched < required) {
            const span = required - previous;
            const part = span > 0 ? Math.max(0, Math.min(1, (watched - previous) / span)) : 1;
            return (i + part) / n;
        }
        previous = required;
    }
    return 1;
}
function track(rewards, watched, key, info = {}) {
    const n = rewards.length;
    if (!n) return '';
    const position = trackPosition(rewards, watched) * 100;
    const grown = grownTracks.has(key);
    const nextIndex = rewards.findIndex(r => !r.claimed && (r.current || 0) < r.required);
    const compact = n > 6;
    const nodes = rewards.map((r, i) => {
        const reached = r.claimed || watched >= r.required;
        const cls = r.claimed ? 'is-claimed' : reached ? 'is-ready' : i === nextIndex ? 'is-next' : 'is-locked';
        const current = Math.min(Math.round(r.current || 0), r.required);
        const label = r.owned ? t('Owned') : r.claimed ? t('Claimed') : reached ? (autoClaim() ? t('Claiming') : t('Ready')) : i === nextIndex ? t('{time} left', { time: minutesText(r.required - current) }) : minutesText(r.required);
        const picture = slot(r.image, cls, r.claimed);
        const art = i === nextIndex && !reached
            ? `<span class="ring" style="--pct:${r.required ? ((current / r.required) * 100).toFixed(1) : 0}">${picture}</span>`
            : picture;
        const st = r.owned ? 'owned' : r.claimed ? 'claimed' : reached ? 'ready' : current ? 'progress' : 'locked';
        return `<li class="node ${cls}" style="--x:${(i + 1) / n}" title="${esc(t('{name}: {current} of {required} min', { name: r.name, current, required: r.required }))}"
            ${pv({ image: r.image, name: r.name, game: info.game, campaign: info.campaign, platform: info.platform, state: st, current, required: r.required, repeatable: r.repeatable, endsAt: info.endsAt })}>
            ${art}${compact ? '' : `<span class="node-name">${esc(r.name)}</span>`}<span class="node-min">${label}</span></li>`;
    }).join('');
    return `<div class="track ${compact ? 'compact' : ''}" style="--n:${n}" data-pv-group>
        <div class="track-rail"><span class="track-start"></span><i class="track-fill" data-track="${esc(key)}" data-p="${position.toFixed(2)}" style="width:${grown ? position.toFixed(2) : 0}%"></i></div>
        <ol class="track-nodes">${nodes}</ol></div>`;
}

function rig(a, m) {
    const p = a.platform;
    const who = `<div class="who">${avatar(a)}<div class="who-text"><b>${esc(a.login)}</b>${plat(p)}</div></div>`;
    const actions = `<div class="rig-actions">
        <button class="icon-btn sm" title="${a.paused ? t('Resume') : t('Pause')}" data-act="pause" data-id="${a.id}" data-v="${a.paused ? '0' : '1'}">${icon(a.paused ? 'play' : 'pause')}</button>
        <button class="icon-btn sm" title="${t('Check again now')}" data-act="refresh" data-id="${a.id}">${icon('refresh')}</button></div>`;
    const top = `<div class="rig-top">${who}${statusPill(m.status, a.paused)}${actions}</div>`;

    if (m.status === 'MINING' && !a.paused) {
        const rewards = m.rewards || [];
        const watched = Math.max(0, ...rewards.map(r => r.current || 0));
        const next = rewards.find(r => !r.claimed && (r.current || 0) < r.required);
        const parts = [];
        if (next) parts.push(t('{name} unlocks in {time}.', { name: `<b>${esc(next.name)}</b>`, time: `<b>${minutesText(next.required - (next.current || 0))}</b>` }));
        else parts.push(autoClaim() ? t('Every reward is reached. Claiming them now.') : t('Every reward is reached. Claim them below.'));
        if (next && m.minutesLeftAll > next.required - (next.current || 0)) parts.push(t('Everything in this campaign is done in {time}.', { time: `<b>${minutesText(m.minutesLeftAll)}</b>` }));
        if (m.campaignEndsAt) parts.push(t('The campaign ends in {time}.', { time: `<b data-left="${m.campaignEndsAt}"></b>` }));
        if (m.campaignEndsAt && m.minutesLeftAll * 60000 > m.campaignEndsAt - Date.now()) parts.push(t('Not every reward can be finished before it ends, so DropMiner goes for the ones that can.'));
        const art = bigArt(m.gameImage || boxArt(m.game));
        return `<section class="rig rig--live ${p}">
            <div class="rig-art">${img(art, '', 'game')}</div>
            <div class="rig-body">
                ${top}
                <div class="rig-title"><h2 class="rig-game"><button class="linkish" data-act="open-game" data-key="${gameKey(m.game)}" title="${t('Open details')}">${esc(m.game)}</button></h2><span class="rig-campaign">${esc(m.campaignName || '')}</span>${m.urgent ? `<span class="soon-chip" title="${t('It ends within 24 hours, so DropMiner earns it before your other games.')}">${icon('fire')}${t('Ends soon, earning it first')}</span>` : ''}</div>
                <div class="readout"><div class="readout-num"><span>${Math.round(watched)}</span><small>${t('min watched')}</small></div><p class="readout-text">${parts.join(' ')}</p></div>
                ${track(rewards, watched, `${a.id}:${m.campaignId}`, { game: m.game, campaign: m.campaignName, platform: p, endsAt: m.campaignEndsAt })}
                ${alsoRow(m, p)}
                ${rigNotices(a, m)}
                <footer class="rig-foot">
                    ${mi('tv', t('Watching {channel}', { channel: `<button class="linkish" data-act="open" data-url="${esc(channelUrl(p, m.channel))}" title="${t('Open the stream in your browser')}"><b>${esc(m.channelDisplay || m.channel || '')}</b></button>` }))}
                    <button class="foot-btn ${m.viewing ? 'on' : ''}" data-act="view" data-id="${a.id}" data-v="${m.viewing ? '0' : '1'}"
                        title="${m.viewing ? t('Hide the stream again. DropMiner keeps earning.') : t('Watch this stream in a window. DropMiner keeps earning.')}">
                        ${icon(m.viewing ? 'eye' : 'eyeOff')}<span>${m.viewing ? t('In a window') : t('Hidden and muted')}</span></button>
                    <span class="live-dot"><span>${m.progressAt ? t('Progress from {platform}, updated {time}', { platform: platName(p), time: `<span data-miner="${a.id}:progressAt"></span>` }) : t('Waiting for the first progress update')}</span></span>
                    ${mi('clock', t('Next full check {time}', { time: `<span data-miner="${a.id}:next"></span>` }))}
                </footer>
            </div></section>`;
    }

    let body;
    if (m.status === 'LOGIN_REQUIRED') {
        body = notice('flare', t('This account was logged out. Log in again to keep earning.'), `<button class="btn sm gold" data-act="relogin" data-id="${a.id}" data-platform="${p}">${icon('login')}${t('Log in again')}</button>`);
    } else if (a.paused) {
        body = `<p class="quiet">${t('Paused. Resume it to keep earning drops.')}</p><button class="btn sm" data-act="pause" data-id="${a.id}" data-v="0">${icon('play')}${t('Resume')}</button>`;
    } else if (m.status === 'IDLE') {
        const warning = m.warningKey ? t(m.warningKey, m.warningVars) : m.warning;
        body = `<p class="quiet">${esc(minerMessage(m))}</p>${warning ? notice('ember', esc(warning)) : ''}<button class="btn sm" data-nav="drops">${icon('drops')}${t('Find games with drops')}</button>`;
    } else if (!m.status || m.status === 'STARTING') {
        body = `<p class="quiet"><span class="spinner"></span>${esc(minerMessage(m))}</p><div class="sk-stack" aria-hidden="true"><span class="sk sk-line w60"></span><span class="sk sk-line w35"></span></div>`;
    } else {
        body = `<p class="quiet">${esc(minerMessage(m))}</p>`;
    }
    return `<section class="rig rig--quiet ${p}">${top}<div class="rig-quiet-body">${body}${rigNotices(a, m)}</div></section>`;
}

const channelUrl = (platform, login) => (platform === 'kick' ? `https://kick.com/${encodeURIComponent(login || '')}` : `https://www.twitch.tv/${encodeURIComponent(login || '')}`);

/** "Also earning" on the Mining card: every other campaign this stream moves forward, plus the plan for the game. */
function alsoRow(m, p) {
    const also = m.also || [];
    const est = m.gameEstimate;
    const lines = [];
    if (m.earningCampaigns > 1) lines.push(t('This stream earns {rewards} across {campaigns} at once.', { rewards: `<b>${plural(m.earningRewards, 'reward')}</b>`, campaigns: `<b>${plural(m.earningCampaigns, 'campaign')}</b>` }));
    if (est && est.campaigns > 1) {
        lines.push(est.streams > 1
            ? t('Everything in {game}: about {time}, on {streams} streams one after another.', { game: esc(m.game), time: `<b>${minutesText(est.minutes)}</b>`, streams: est.streams })
            : t('Everything in {game}: about {time}.', { game: esc(m.game), time: `<b>${minutesText(est.minutes)}</b>` }));
    }
    if (!also.length && !lines.length) return '';
    const chips = also.map(x => {
        const n = x.next;
        const pct = n && n.required ? Math.min(100, (n.current / n.required) * 100) : 0;
        return `<div class="also-chip" ${n ? pv({ image: n.image, name: n.name, game: x.game, campaign: x.name, platform: p, state: n.current ? 'progress' : 'locked', current: n.current, required: n.required, endsAt: x.endsAt }) : ''}>
            ${slot(n?.image, 'sm', false)}
            <div class="also-text"><b>${esc(x.name)}</b><span class="also-meta"><span>${plural(x.rewardsLeft, 'reward')}</span>${x.endsAt ? `<span>${icon('clock')}<span data-left="${x.endsAt}"></span></span>` : ''}</span>
                <span class="mini-bar"><i style="width:${pct.toFixed(1)}%"></i></span></div></div>`;
    }).join('');
    return `<div class="also">
        ${also.length ? `<div class="also-head">${icon('sparkle')}<span>${t('Also earning on this stream')}</span></div><div class="also-list" data-pv-group>${chips}</div>` : ''}
        ${lines.length ? `<p class="also-plan">${lines.join(' ')}</p>` : ''}
    </div>`;
}

/** The account's status line, translated when the background process sent a known message. */
function minerMessage(m) {
    if (m.messageKey) return t(m.messageKey, m.messageVars);
    if (!m.message || m.message === 'Nothing to mine') return t('Nothing to earn right now. Add a game that has drops running, or wait for your games to start new campaigns.');
    if (m.message === 'Starting…') return t('Starting up');
    return m.message;
}
function issueText(issue) {
    if (issue.key === 'notLinked') return t('Can’t claim “{reward}”: your {owner} account isn’t linked to {platform} ({login}). Link it, then the reward can be claimed.', issue.vars);
    if (issue.key === 'failed') return `${t('Couldn’t claim “{reward}” ({detail}).', issue.vars)}${issue.vars?.retry ? ` ${t('Trying again in 10 minutes.')}` : ''}`;
    return issue.message;
}

function rigNotices(a, m) {
    let html = '';
    for (const issue of m.claimIssues || []) {
        const action = issue.notLinked && issue.linkUrl
            ? `<button class="btn sm gold" data-act="open" data-url="${esc(issue.linkUrl)}">${icon('link')}${t('Link account')}</button>`
            : '';
        html += notice(issue.notLinked ? 'ember' : 'flare', esc(issueText(issue)), action);
    }
    const ready = m.ready || [];
    if (ready.length && !autoClaim()) {
        const names = ready.slice(0, 3).map(r => `<b>${esc(r.reward)}</b>`).join(', ');
        const line = ready.length > 3 ? t('{rewards} ready to claim: {names} and more.', { rewards: plural(ready.length, 'reward'), names }) : t('{rewards} ready to claim: {names}.', { rewards: plural(ready.length, 'reward'), names });
        html += notice('info', `${line} ${t('Auto-claim is off.')}`,
            `<button class="btn sm gold" data-act="claim-ready" data-id="${a.id}">${icon('gift')}${t('Claim now')}</button>`);
    }
    return html ? `<div class="rig-notices">${html}</div>` : '';
}

function lootCard(c) {
    const fresh = freshSince != null && c.at > freshSince;
    return `<div class="loot ${fresh ? 'is-fresh' : ''}" title="${esc(c.reward)}" ${pv({ image: c.image, name: c.reward, game: c.game, platform: c.platform, state: 'claimed', at: c.at, login: c.login })}>${slot(c.image, 'lg is-claimed', true)}
        <div class="loot-name">${esc(c.reward)}</div><div class="loot-game">${esc(c.game || '')}</div>
        <div class="loot-who">${plat(c.platform)}<span>${esc(c.login)}</span></div><div class="loot-time" data-ago="${c.at}"></div></div>`;
}

// ---- My games per account: each account can skip games (your brother doesn't need Overwatch) -----------
function accountChips(g) {
    if (state.accounts.length < 2 || !g.mine) return '';
    const chips = state.accounts.map(a => {
        const on = !(a.skipGames || []).includes(g.key);
        return `<button class="acc-chip ${on ? 'is-on' : ''}" data-act="game-account" data-key="${g.key}" data-id="${esc(a.id)}" data-on="${on ? '0' : '1'}" aria-pressed="${on}"
            title="${esc(on ? t('{login} earns {game}. Click to skip it for this account.', { login: a.login, game: g.name }) : t('{login} skips {game}. Click to earn it on this account too.', { login: a.login, game: g.name }))}">${icon(on ? 'check' : 'close')}${esc(a.login)}</button>`;
    }).join('');
    return `<div class="acc-chips"><span>${t('Earn on:')}</span>${chips}</div>`;
}

// ---- your queue: pinned campaigns are earned first, in your order ---------------------------------
const queueKey = (platform, id) => `${platform}:${id}`;
function queuePos(c) {
    const i = (state.queue || []).findIndex(q => q.platform === c.platform && String(q.campaignId) === String(c.id));
    return i < 0 ? null : i + 1;
}
function pinButton(c, done) {
    const pos = queuePos(c);
    if (pos) return `<button class="pin-btn is-pinned" data-act="pin" data-platform="${c.platform}" data-id="${esc(c.id)}" title="${t('Unpin. DropMiner goes back to its normal order for this campaign.')}">${icon('pin')}${t('Pinned #{n}', { n: pos })}</button>`;
    if (done) return '';
    return `<button class="pin-btn" data-act="pin" data-platform="${c.platform}" data-id="${esc(c.id)}" title="${t('Pin it: DropMiner earns your pinned campaigns first, in your order, and finishes each one before moving on.')}">${icon('pin')}${t('Pin')}</button>`;
}
function queueSection() {
    const queue = state.queue || [];
    if (!queue.length) {
        return state.accounts.length ? `<p class="quiet queue-hint">${icon('pin')}${t('Want a skin first? Press Pin on a campaign in My campaigns or a game’s details. DropMiner earns your pinned campaigns first, in your order.')}</p>` : '';
    }
    const earning = new Set();
    for (const m of state.miners) {
        if (m.status !== 'MINING') continue;
        const acc = state.accounts.find(a => a.id === m.accountId);
        if (!acc || acc.paused) continue;
        if (m.campaignId) earning.add(queueKey(m.platform, m.campaignId));
        for (const x of m.also || []) earning.add(queueKey(m.platform, x.id));
    }
    const now = Date.now();
    const rows = queue.map((q, i) => {
        const key = queueKey(q.platform, q.campaignId);
        const c = state.catalog.find(x => x.platform === q.platform && String(x.id) === String(q.campaignId));
        const rewards = c ? c.rewards : [];
        const done = c && rewards.length && rewards.every(r => rewardDone(c, r));
        const ended = (c?.endAt || q.endAt) && (c?.endAt || q.endAt) < now;
        const status = done ? `${icon('checkCircle')}${t('Done')}`
            : ended ? `${icon('clock')}${t('Ended')}`
                : earning.has(key) ? `${icon('mining')}<b class="gold-text">${t('Earning now')}</b>`
                    : !c ? `${icon('clock')}${t('Loading drops')}…`
                        : `${icon('tv')}${t('Waiting its turn, or for a streamer to go live')}`;
        const open = rewards.filter(r => !rewardDone(c, r) && r.required);
        const left = open.length ? Math.max(...open.map(r => r.required - Math.min(r.current || 0, r.required))) : 0;
        return `<div class="queue-row ${done || ended ? 'is-done' : ''} ${earning.has(key) ? 'is-earning' : ''}">
            <span class="order-num">${i + 1}</span>
            <div class="queue-slots" data-pv-group>${rewards.slice(0, 3).map(r => slot(r.image, `sm ${rewardDone(c, r) ? 'is-claimed' : ''}`, Boolean(rewardDone(c, r)))).join('')}${rewards.length > 3 ? `<span class="more">+${rewards.length - 3}</span>` : ''}</div>
            <div class="queue-text"><div class="order-name">${esc(c?.name || q.name)}</div>
                <div class="order-sub">${plat(q.platform)}<span>${esc(c?.game?.name || q.game)}</span>${left && !done && !ended ? `<span>· ${t('{time} left', { time: minutesText(left) })}</span>` : ''}</div>
                <div class="order-sub">${status}</div></div>
            <div class="order-tools">
                <button class="icon-btn sm" title="${t('Move up')}" data-act="queue-move" data-key="${esc(key)}" data-v="-1" ${i === 0 ? 'disabled' : ''}>${icon('up')}</button>
                <button class="icon-btn sm" title="${t('Move down')}" data-act="queue-move" data-key="${esc(key)}" data-v="1" ${i === queue.length - 1 ? 'disabled' : ''}>${icon('down')}</button>
                <button class="icon-btn sm danger" title="${t('Unpin')}" data-act="pin" data-platform="${q.platform}" data-id="${esc(q.campaignId)}">${icon('close')}</button>
            </div></div>`;
    }).join('');
    return `<h2 class="section-title">${icon('pin')}${t('Your queue')}<button class="btn sm ghost queue-clear" data-act="queue-clear">${t('Clear queue')}</button></h2>
        <p class="quiet">${t('DropMiner earns these first, top to bottom, and finishes each one before moving on. When nobody is live for them, it earns your other games as usual.')}</p>
        <div class="queue">${rows}</div>`;
}

// ---- campaign pieces (drawer + My campaigns) ------------------------------------------------
function rewardItem(c, r) {
    const done = rewardDone(c, r);
    const current = Math.min(Math.round(r.current || 0), r.required || 0);
    const ready = !done && r.required && current >= r.required;
    const label = done === 'owned' ? t('Already owned') : done ? t('Claimed') : ready ? (autoClaim() ? t('Claiming') : t('Ready to claim')) : current ? t('{current} of {required}', { current, required: minutesText(r.required) }) : minutesText(r.required);
    return `<div class="reward ${done ? 'is-claimed' : ''}" title="${esc(r.name)}" ${pv({ image: r.image, name: r.name, game: c.game.name, campaign: c.name, platform: c.platform, state: rewardState(done, ready, current), current, required: r.required, repeatable: r.repeatable, endsAt: c.endAt })}>${slot(r.image, `md ${done ? 'is-claimed' : ''}`, Boolean(done))}
        <span class="reward-name">${esc(r.name)}</span><span class="reward-state">${label}</span>
        ${!done && current ? `<span class="mini-bar"><i style="width:${Math.min(100, (current / r.required) * 100)}%"></i></span>` : ''}</div>`;
}
function campaignBlock(c, showPlatform = false) {
    const total = c.rewards.length;
    const owned = c.rewards.filter(r => rewardDone(c, r) === 'owned').length;
    const done = c.rewards.filter(r => rewardDone(c, r) === 'claimed').length;
    // Rewards in a campaign fill at the same time, so the whole campaign takes as long as its slowest unfinished reward.
    const open = c.rewards.filter(r => !rewardDone(c, r) && r.required);
    const left = Math.max(0, ...open.map(r => r.required - Math.min(r.current || 0, r.required)));
    const started = open.some(r => (r.current || 0) > 0);
    const where = c.channels.length === 1 ? t('Only on {channel}', { channel: esc(c.channels[0].displayName) })
        : c.channels.length ? plural(c.channels.length, 'channel') : t('Any channel with drops on');
    return `<section class="camp ${c.platform}">
        <header class="camp-head"><h4>${esc(c.name)}</h4>${showPlatform ? plat(c.platform) : ''}${pinButton(c, total && done + owned === total)}${total && done + owned === total ? `<span class="done-tag">${icon('checkCircle')}${owned ? t('Nothing left') : t('Done')}</span>`
            : c.endAt && c.endAt - Date.now() < 86400000 ? `<span class="soon-chip">${icon('fire')}${t('Ends in {time}', { time: `<span data-left="${c.endAt}"></span>` })}</span>` : ''}</header>
        <div class="meta">
            ${c.endAt ? mi('calendar', t('Ends {date}, {time} left', { date: dateText(c.endAt), time: `<span data-left="${c.endAt}"></span>` })) : ''}
            ${mi('tv', where)}
            ${left ? mi('hourglass', t(started ? '{time} left for everything' : '{time} for everything', { time: minutesText(left) })) : ''}
            ${total ? mi('gift', owned ? t('{done} of {total} claimed, {owned} already yours', { done, total, owned }) : t('{done} of {total} claimed', { done, total })) : ''}
        </div>
        ${total ? `<div class="reward-grid" data-pv-group>${c.rewards.map(r => rewardItem(c, r)).join('')}</div>` : `<p class="quiet">${t('The rewards for this campaign are still loading.')}</p>`}
    </section>`;
}
function linkPanel(campaigns) {
    const l = linkInfo(campaigns);
    const owner = campaigns.find(c => c.owner)?.owner;
    const detail = l.state === 'yes'
        ? (owner ? t('Drops for this game go to your {owner} account.', { owner: esc(owner) }) : t('Drops for this game reach your game account.'))
        : l.state === 'no'
            ? (l.exact ? t('Link your game account, or the watch time won’t count for these drops.') : owner ? t('Your Twitch connections don’t show an {owner} account. Link it so the drops count.', { owner: esc(owner) }) : t('Your Twitch connections don’t show a game account. Link it so the drops count.'))
            : t('DropMiner reads your Twitch connections page to check this.');
    const button = l.linkUrl
        ? `<button class="btn sm ${l.state === 'no' ? 'gold' : 'ghost'}" data-act="open" data-url="${esc(l.linkUrl)}">${icon('external')}${l.state === 'yes' ? t('Manage') : t('Link account')}</button>`
        : '';
    return `<section class="link-panel ${l.state}"><span class="link-panel-icon">${icon(l.state === 'no' ? 'unlink' : 'link')}</span>
        <div><b>${esc(l.text)}</b><span>${detail}</span></div>${button}</section>`;
}
function drawerHtml() {
    const key = ui.drawerKey;
    if (!key) return '';
    const campaigns = state.catalog.filter(c => gameKey(c.game.name) === key && isLive(c));
    const game = state.games.find(g => g.key === key);
    if (!campaigns.length) {
        return `<div class="drawer-body" style="padding-top:26px"><button class="icon-btn drawer-close" data-act="close-drawer" title="${t('Close')}">${icon('close')}</button>
            ${empty('drops', t('No drops running'), t('{name} has no active campaigns right now.', { name: esc(game?.name || t('This game')) }))}</div>`;
    }
    const name = campaigns[0].game.name;
    const mined = minedKeys().has(key);
    const notify = notifyKeys().has(key);
    const art = bigArt(campaigns.find(c => c.game.image)?.game.image || boxArt(name));
    const platforms = [...new Set(campaigns.map(c => c.platform))];
    const rewards = campaigns.reduce((n, c) => n + c.rewards.length, 0);
    return `<div class="drawer-hero" style="--art:url('${esc(art)}')">
            <div class="drawer-art">${img(art, '', 'game')}</div>
            <div class="drawer-title">
                <h2>${esc(name)}</h2>
                <div class="drawer-plats">${platforms.map(plat).join('')}</div>
                <div class="drawer-sub">${t('{campaigns} with {rewards}', { campaigns: plural(campaigns.length, 'campaign'), rewards: plural(rewards, 'reward') })}</div>
                <div class="drawer-actions">${mineButton(name, mined, allDone(campaigns), '')}${bellButton(name, notify, true)}</div>
            </div>
            <button class="icon-btn drawer-close" data-act="close-drawer" title="${t('Close')}">${icon('close')}</button>
        </div>
        <div class="drawer-body">${linkPanel(campaigns)}${campaigns.map(c => campaignBlock(c, platforms.length > 1)).join('')}</div>`;
}

// ---- free games & giveaways -------------------------------------------------------------
const LAUNCHER_NAMES = { steam: 'Steam', epic: 'Epic Games', gog: 'GOG Galaxy', ubisoft: 'Ubisoft Connect', ea: 'EA app', battlenet: 'Battle.net', riot: 'Riot Client', xbox: 'Xbox app', amazon: 'Amazon Games', itch: 'itch.io', rockstar: 'Rockstar Games' };
const OPENS_IN = { steam: 'Steam', epic: 'Epic Games', xbox: 'Microsoft Store' };
const STORE_NAMES = { steam: 'Steam', epic: 'Epic Games', gog: 'GOG', ubisoft: 'Ubisoft', itch: 'itch.io', battlenet: 'Battle.net', ea: 'EA', drmfree: 'DRM-free', pc: 'PC', ps: 'PlayStation', xbox: 'Xbox', switch: 'Switch', android: 'Android', ios: 'iOS', vr: 'VR', prime: 'Prime Gaming' };
const money = n => `$${Number(n).toFixed(n % 1 ? 2 : 0)}`;
const compact = n => (n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, '')}k` : String(n));

function freeWhen(item) {
    if (!item.endsAt) return `${icon('clock')}<span>${t('No end date')}</span>`;
    const left = item.endsAt - Date.now();
    const soon = left < 86400000;
    // Only the time itself ticks (the clock rewrites [data-left] elements every second).
    return `${icon('clock')}<span class="${soon ? 'is-soon' : ''}">${t('Free for {time} more', { time: `<span data-left="${item.endsAt}">${dur(left)}</span>` })}</span>`;
}
function freeWhere(item) {
    const site = `<b dir="ltr">${esc(item.host || '')}</b>`;
    const ok = item.official ? `<span class="free-ok" title="${t('Official store')}">${icon('checkCircle')}</span>` : '';
    if (item.isKey && item.store) {
        // A key: where you get it, and the launcher you redeem it in.
        return `<p class="free-line">${icon('link')}<span>${t('Get the key on {site}', { site })}</span>${ok}</p>`
            + `<p class="free-line">${icon('rocket')}<span>${t('Redeem it in {launcher}', { launcher: `<b>${esc(LAUNCHER_NAMES[item.store])}</b>` })}</span></p>`;
    }
    if (item.isKey) {
        // Not a key: claimed on that site itself (IndieGala, STOVE…), often a DRM-free download.
        return `<p class="free-line">${icon('external')}<span>${t('Claim on {site}', { site })}</span>${ok}</p>`
            + (item.drmFree ? `<p class="free-line">${icon('download')}<span>${t('DRM-free download, no launcher needed')}</span></p>` : '');
    }
    return `<p class="free-line">${freeWhereLine(item)}</p>`;
}
function freeWhereLine(item) {
    if (item.opens) return `${icon('rocket')}<span>${t('Opens in {app}', { app: `<b>${esc(OPENS_IN[item.opens])}</b>` })}</span>`;
    if (!item.host) return '';
    if (!item.direct) return `${icon('external')}<span>${t('Opens the giveaway page')}</span>`;
    return `${icon('external')}<span>${t('Claim on {site}', { site: `<b dir="ltr">${esc(item.host)}</b>` })}</span>${item.official ? `<span class="free-ok" title="${t('Official store')}">${icon('checkCircle')}</span>` : ''}`;
}
function ratingChip(item) {
    const r = item.rating;
    if (r && r.total >= 50) return `<span class="free-rating ${item.tier || ''}" title="${t('{pct}% positive on Steam', { pct: r.pct })}">${icon('trophy')}${esc(r.desc ? t(r.desc) : `${r.pct}%`)} <em dir="ltr">${t('{count} reviews', { count: compact(r.total) })}</em></span>`;
    return item.kind === 'game' ? `<span class="free-rating unrated">${t('No Steam rating')}</span>` : '';
}
// The launcher it ends up in (or the platforms, for console and phone stuff).
const storeChips = item => item.store
    ? `<span class="free-store launcher-${item.store}">${esc(LAUNCHER_NAMES[item.store])}</span>`
    : (item.platforms || []).slice(0, 3).map(p => `<span class="free-store">${esc(p === 'drmfree' ? t('DRM-free') : STORE_NAMES[p] || t('Other'))}</span>`).join('');

function freeActions(item) {
    if (item.claimed) {
        return `<span class="free-done">${icon('checkCircle')}${t('Claimed')}</span>
            <button class="btn sm ghost" data-act="free-mark" data-id="${esc(item.id)}" data-v="unclaimed">${t('Undo')}</button>`;
    }
    return `<button class="btn gold free-get" data-act="free-open" data-id="${esc(item.id)}">${icon(item.opens ? 'rocket' : 'external')}${item.isKey && item.store ? t('Get the key') : item.kind === 'game' || item.isKey ? t('Get it') : t('Claim')}</button>
        <button class="icon-btn ${item.opened ? 'is-hint' : ''}" data-act="free-mark" data-id="${esc(item.id)}" data-v="claimed" title="${t('I got it')}" aria-label="${t('I got it')}">${icon('check')}</button>
        <button class="icon-btn" data-act="free-mark" data-id="${esc(item.id)}" data-v="hidden" title="${t('Hide')}" aria-label="${t('Hide')}">${icon('eyeOff')}</button>`;
}

function freeCard(item) {
    const priceTag = item.worth
        ? `<span class="free-price"><s dir="ltr">${money(item.worth)}</s><b>${t('Free')}</b></span>`
        : `<span class="free-price"><b>${t('Free')}</b></span>`;
    return `<article class="free-card ${item.claimed ? 'is-claimed' : ''}" data-key="${esc(item.id)}">
        <div class="free-art">${img(item.image, '', 'games')}${priceTag}</div>
        <div class="free-body">
            <div class="free-tags">${item.isKey && (item.store || !item.drmFree) ? `<span class="give-type key">${t(item.store ? 'Game key' : 'Other store')}</span>` : ''}${storeChips(item)}${ratingChip(item)}</div>
            <h3 class="free-title" title="${esc(item.title)}">${esc(item.title)}</h3>
            <p class="free-line">${freeWhen(item)}</p>
            ${freeWhere(item)}
        </div>
        <div class="free-actions">${freeActions(item)}</div>
    </article>`;
}

const GIVE_TYPES = { item: 'Skin or item', dlc: 'DLC', beta: 'Beta access' };
function giveCard(item) {
    const open = ui.freeSteps.has(item.id);
    const steps = item.instructions ? item.instructions.split('\n').map(s => s.replace(/^\s*\d+[.)]\s*/, '')).filter(Boolean) : [];
    return `<article class="give-card ${item.claimed ? 'is-claimed' : ''} ${item.mine ? 'is-mine' : ''}" data-key="${esc(item.id)}">
        <div class="give-art">${img(item.image, '', 'gift')}${item.mine ? `<span class="give-mine">${icon('crown')}${t('Your game')}</span>` : ''}</div>
        <div class="free-body">
            <div class="free-tags"><span class="give-type ${item.sub}">${t(GIVE_TYPES[item.sub] || 'Skin or item')}</span>${item.prime ? '<span class="free-store prime">Prime Gaming</span>' : ''}${storeChips(item)}</div>
            <h3 class="free-title" title="${esc(item.title)}">${esc(item.title)}</h3>
            <p class="free-line">${freeWhen(item)}</p>
            ${item.store ? `<p class="free-line">${icon('rocket')}<span>${t('Goes to your {launcher} account', { launcher: `<b>${esc(LAUNCHER_NAMES[item.store])}</b>` })}</span></p>` : ''}
            <p class="free-line">${freeWhereLine({ ...item, opens: null })}</p>
            ${steps.length ? `<button class="linkish give-steps-toggle" data-act="free-steps" data-id="${esc(item.id)}" aria-expanded="${open}">${icon(open ? 'up' : 'down')}${t('How to claim')}</button>
                ${open ? `<ol class="give-steps">${steps.map(s => `<li>${esc(s)}</li>`).join('')}</ol>` : ''}` : ''}
        </div>
        <div class="free-actions">${freeActions(item)}</div>
    </article>`;
}

/** Shown when the feature is off, or nothing could be loaded yet. */
function freeOffOrEmpty(f, kindLabel) {
    if (!f?.on) {
        return empty('giftOpen', t('Free games and giveaways are off'), t('Turn them on to see free-to-keep games, skins, items and betas from official stores.'),
            `<button class="btn gold" data-act="free-enable">${icon('power')}${t('Turn on')}</button>`);
    }
    if (!f.updatedAt) {
        return f.error
            ? empty('alertCircle', t('Couldn’t load free stuff'), t('Check your internet. DropMiner tries again by itself in a few minutes.'), `<button class="btn" data-act="free-refresh">${icon('refresh')}${t('Try again')}</button>`)
            : skeletonTiles(6);
    }
    return empty('gift', kindLabel, t('Nothing right now. DropMiner checks again every 30 minutes and tells you when something new shows up.'));
}

function freeCredit(f) {
    const when = f?.updatedAt ? t('Checked {time}.', { time: ago(f.updatedAt) }) : '';
    return `<p class="free-credit">${icon('info')}<span>${t('Data by {source} and the Epic Games Store.', { source: `<button class="linkish" data-act="open" data-url="https://www.gamerpower.com">GamerPower</button>` })}
        ${t('DropMiner only opens the official page: you claim it with your own account.')} ${when}</span></p>`;
}

function hiddenByYou(f, kind) {
    const list = (f.userHidden || []).filter(h => (kind === 'game' ? h.kind === 'game' : h.kind !== 'game'));
    if (!list.length) return '';
    const open = ui.freeShowHidden;
    return `<button class="linkish free-more" data-act="free-show-hidden">${icon(open ? 'up' : 'down')}${t('Hidden by you ({n})', { n: list.length })}</button>
        ${open ? `<div class="free-hidden-list">${list.map(h => `<div class="free-hidden-row"><span>${esc(h.title)}</span><button class="btn sm ghost" data-act="free-mark" data-id="${esc(h.id)}" data-v="unhidden">${icon('eye')}${t('Show again')}</button></div>`).join('')}</div>` : ''}`;
}

/** Home page: one line with what's free right now. */
function freeStrip() {
    const f = state.freebies;
    if (!f?.on || !f.updatedAt) return '';
    const games = (f.games || []).filter(x => !x.claimed).length;
    const gives = (f.giveaways || []).filter(x => !x.claimed).length;
    if (!games && !gives) return '';
    const parts = [games ? plural(games, 'free game') : '', gives ? plural(gives, 'giveaway') : '', f.worth ? t('about {price} in total', { price: `<b dir="ltr">${money(f.worth)}</b>` }) : ''].filter(Boolean);
    return `<div class="free-strip">${icon('giftOpen')}<div class="free-strip-text"><b>${t('Free right now')}</b><span>${parts.join(' · ')}</span></div>
        ${games ? `<button class="btn sm gold" data-nav="free">${t('Free games')}</button>` : ''}${gives ? `<button class="btn sm" data-nav="giveaways">${t('Giveaways')}</button>` : ''}</div>`;
}

/** Settings → Free games & giveaways. */
function freebiesGroup() {
    const s = state.settings;
    const found = state.freebies?.launchers || {};
    // The Microsoft Store is part of Windows, so it isn't listed as "found".
    const names = Object.keys(LAUNCHER_NAMES).filter(id => id !== 'xbox' && found[id]).map(id => LAUNCHER_NAMES[id]);
    const stores = [['freeSteam', 'Steam'], ['freeEpic', 'Epic Games'], ['freeGog', 'GOG Galaxy'], ['freeUbisoft', 'Ubisoft Connect'], ['freeEa', 'EA app'],
        ['freeBattlenet', 'Battle.net'], ['freeRiot', 'Riot Client'], ['freeXbox', 'Xbox / Microsoft Store'], ['freeItch', 'itch.io'], ['freeRockstar', 'Rockstar Games'],
        ['freeOtherPc', t('Other PC')], ['freeConsoles', t('Consoles')], ['freeMobile', t('Phones')]];
    return `<section class="group">
        <header class="group-head"><span class="group-icon">${icon('giftOpen')}</span><div><h3>${t('Free games & giveaways')}</h3><p>${t('Free-to-keep games, skins, items and betas. DropMiner only lists them and opens the official page: you claim them yourself.')}</p></div></header>
        ${toggleRow('freebies', 'gift', 'Show free games and giveaways', 'Adds the Free games and Giveaways pages, checked every 30 minutes.')}
        ${s.freebies ? `
        <div class="row"><span class="row-icon">${icon('trophy')}</span><span class="row-text"><b>${t('Quality filter for free games')}</b><span>${t('Hides games with bad Steam reviews or almost no value. You can still open them from the Free games page.')}</span></span>
            ${seg('free-quality', s.freeQuality, [['good', t('Good games')], ['great', t('Great only')], ['off', t('Show all')]])}</div>
        <div class="row"><span class="row-icon">${icon('monitor')}</span><span class="row-text"><b>${t('Launchers and platforms')}</b><span>${t('Only show free stuff that ends up in these. Every card says which launcher it goes to and where you claim it.')}</span></span></div>
            <div class="free-pills" role="group" aria-label="${t('Launchers and platforms')}">${stores.map(([key, label]) => `<button class="free-pill ${s[key] ? 'is-on' : ''}" data-act="setting-flip" data-key="${key}" aria-pressed="${Boolean(s[key])}">${s[key] ? icon('check') : ''}${esc(label)}</button>`).join('')}</div>
        ${toggleRow('freeKeys', 'link', 'Game keys from partner sites', 'Also show free game keys from partner sites like Alienware Arena, Fanatical or IndieGala. You get the key there, then redeem it in the launcher.')}
        ${toggleRow('freeLaunchers', 'rocket', 'Open in the launcher', 'Steam, Epic Games and Microsoft Store pages open right in the app when it’s installed. Other stores open their official page in your browser.')}
        ${s.freeLaunchers ? `<div class="row-note ok">${icon(names.length ? 'checkCircle' : 'info')}<span>${names.length ? t('Found on this PC: {list}.', { list: names.join(', ') }) : t('No game launchers found, so pages open in your browser.')}</span></div>` : ''}
        ${toggleRow('freePrime', 'crown', 'Show Prime Gaming loot', 'These need an Amazon Prime subscription.')}
        ${toggleRow('freeWeekends', 'calendar', 'Show free weekends', 'Games you can play for free for a few days but don’t get to keep. Marked clearly.')}
        ${toggleRow('freeOfficialOnly', 'shield', 'Official stores only', 'Only giveaways on big stores and platforms like Steam, Epic, GOG, Ubisoft or Prime Gaming, not on other publisher sites.')}
        ${toggleRow('notifyFreeGames', 'bell', 'Tell me about new free games', 'A notification when a new free game shows up that passes the quality filter.')}
        ${toggleRow('notifyGiveaways', 'bellRing', 'Tell me about giveaways for my games', 'A notification when there’s a new skin, item or beta for a game on My games.')}
        ${toggleRow('freeDiscord', 'webhook', 'Also send them to Discord', 'Uses the Discord webhook from Notifications.')}` : ''}
    </section>`;
}

// ---- pages -------------------------------------------------------------------------
const pages = {
    home() {
        const accounts = state.accounts;
        const mining = state.miners.filter(m => m.status === 'MINING' && !accounts.find(a => a.id === m.accountId)?.paused).length;
        const today = state.claims.filter(c => Date.now() - c.at < 86400000).length;
        const allPaused = accounts.length > 0 && accounts.every(a => a.paused);
        const lede = !accounts.length
            ? t('Add a Twitch or Kick account and DropMiner earns drops for you in the background.')
            : `${mining ? t('Earning on {n} of {accounts}.', { n: mining, accounts: plural(accounts.length, 'account'), count: accounts.length }) : t('Not earning right now.')} ${today ? t('{rewards} claimed in the last 24 hours.', { rewards: plural(today, 'reward') }) : t('Nothing claimed in the last 24 hours yet.')}`;
        let html = pageHead(t('Mining'), lede, accounts.length
            ? `<button class="btn ghost" data-act="pause-all" data-v="${allPaused ? '0' : '1'}">${icon(allPaused ? 'play' : 'pause')}${allPaused ? t('Resume all') : t('Pause all')}</button>` : '');
        html += freeStrip();
        if (!accounts.length) {
            html += empty('mining', t('No accounts yet'), t('Add the accounts you want to earn drops on. You can add several, for example yours and your brother’s.'),
                `<button class="btn gold" data-act="add-twitch">${icon('plus')}${t('Add Twitch account')}</button><button class="btn" data-act="add-kick">${icon('plus')}${t('Add Kick account')}</button>`);
        } else {
            if (!state.games.some(g => g.mine)) html += notice('info', t('You haven’t picked any games yet. Open Live drops and add the games you want.'), `<button class="btn sm" data-nav="drops">${t('Open Live drops')}</button>`);
            html += `<div class="rigs">${accounts.map(a => rig(a, state.miners.find(m => m.accountId === a.id) || {})).join('')}</div>`;
            html += queueSection();
        }
        html += `<h2 class="section-title">${icon('chest')}${t('Recently claimed')}</h2>`;
        html += state.claims.length
            ? `<div class="shelf" data-pv-group>${state.claims.slice(0, 16).map(lootCard).join('')}</div>`
            : `<p class="quiet">${t('Rewards show up here as soon as DropMiner claims them.')}</p>`;
        return html;
    },

    drops() {
        const now = Date.now();
        const live = state.catalog.filter(c => isLive(c, now));
        const counts = {
            all: new Set(live.map(c => gameKey(c.game.name))).size,
            twitch: new Set(live.filter(c => c.platform === 'twitch').map(c => gameKey(c.game.name))).size,
            kick: new Set(live.filter(c => c.platform === 'kick').map(c => gameKey(c.game.name))).size
        };
        const q = ui.dropsSearch.trim().toLowerCase();
        let groups = groupGames(live.filter(c => ui.dropsPlatform === 'all' || c.platform === ui.dropsPlatform))
            .filter(g => !q || g.name.toLowerCase().includes(q) || g.campaigns.some(c => `${c.name} ${c.rewards.map(r => r.name).join(' ')}`.toLowerCase().includes(q)));
        if (ui.dropsSort === 'ending') groups.sort((a, b) => a.endsAt - b.endsAt);
        else if (ui.dropsSort === 'az') groups.sort((a, b) => a.name.localeCompare(b.name));
        else groups.sort((a, b) => (b.rewards - a.rewards) || (b.campaigns.length - a.campaigns.length) || a.name.localeCompare(b.name));

        let html = pageHead(t('Live drops'), counts.all
            ? t('{games} have drops running on Twitch and Kick right now. Open one to see every reward, or add it and DropMiner starts earning.', { games: plural(counts.all, 'game'), count: counts.all })
            : t('Every game with drops running on Twitch and Kick shows up here.'));
        html += `<div class="toolbar">${searchBox('drops-search', ui.dropsSearch, t('Search games or rewards'))}
            ${seg('drops-platform', ui.dropsPlatform, [['all', t('All'), counts.all], ['twitch', 'Twitch', counts.twitch], ['kick', 'Kick', counts.kick]])}
            ${seg('drops-sort', ui.dropsSort, [['ending', t('Ending soon')], ['popular', t('Most rewards')], ['az', t('A to Z')]])}</div>`;
        const missing = ['twitch', 'kick'].filter(p => !state.platforms[p]);
        if (missing.length === 1 && missing[0] === 'kick') html += notice('info', t('Add a Kick account to see Kick drops here too.'), `<button class="btn sm" data-act="add-kick">${icon('plus')}${t('Add Kick account')}</button>`);
        if (!groups.length) {
            return html + (live.length ? empty('search', t('No games match'), t('Try another name, or clear the search.'))
                : `<p class="quiet loading-note"><span class="spinner"></span>${t('Loading drops')}…</p>${skeletonTiles(10)}`);
        }
        const mined = minedKeys(), notify = notifyKeys();
        html += `<div class="tiles">${groups.map(g => {
            const isMined = mined.has(g.key);
            const done = allDone(g.campaigns);
            const rewards = g.campaigns.flatMap(c => c.rewards.map(r => ({ ...r, done: rewardDone(c, r) })));
            const left = g.endsAt !== Infinity ? g.endsAt - now : null;
            return `<article class="tile ${isMined ? 'is-mined' : ''}" data-act="open-game" data-key="${g.key}" tabindex="0" aria-label="${esc(g.name)}">
                <div class="tile-art">${img(bigArt(g.art || boxArt(g.name)), '', 'game')}
                    <div class="tile-flags">${g.twitch ? plat('twitch') : ''}${g.kick ? plat('kick') : ''}</div>
                    ${isMined ? `<span class="ribbon">${icon(done ? 'checkCircle' : 'mining')}${done === 'claimed' ? t('All claimed') : done ? t('Nothing left') : t('btn|Mining')}</span>` : ''}
                    ${left != null && left < 86400000 ? mi('fire', t('Ends in {time}', { time: `<span data-left="${g.endsAt}"></span>` }), 'ending') : ''}
                </div>
                <div class="tile-info">
                    <h3 class="tile-name" title="${esc(g.name)}">${esc(g.name)}</h3>
                    <div class="tile-meta"><span>${icon('gift')}${plural(g.rewards, 'reward')}</span>${left != null ? `<span>${icon('clock')}<span data-left="${g.endsAt}"></span></span>` : ''}</div>
                    <div class="tile-slots">${rewards.slice(0, 4).map(r => slot(r.image, `sm ${r.done ? 'is-claimed' : ''}`, Boolean(r.done))).join('')}${rewards.length > 4 ? `<span class="more">+${rewards.length - 4}</span>` : ''}</div>
                    ${linkMini(linkInfo(g.campaigns))}
                    <div class="tile-actions">${mineButton(g.name, isMined, done)}${bellButton(g.name, notify.has(g.key))}</div>
                </div></article>`;
        }).join('')}</div>`;
        return html;
    },

    campaigns() {
        const mined = minedKeys(), notify = notifyKeys();
        const keys = new Set([...mined, ...notify]);
        const q = ui.search.trim().toLowerCase();
        const live = state.catalog.filter(c => isLive(c) && keys.has(gameKey(c.game.name)));
        const groups = groupGames(live.filter(c => ui.platform === 'all' || c.platform === ui.platform))
            .filter(g => !q || `${g.name} ${g.campaigns.map(c => `${c.name} ${c.rewards.map(r => r.name).join(' ')}`).join(' ')}`.toLowerCase().includes(q))
            .sort((a, b) => {
                const soon = g => g.campaigns.some(c => c.endAt && c.endAt - Date.now() < 86400000 && !c.rewards.every(r => rewardDone(c, r)));
                const order = key => state.games.findIndex(x => x.key === key);
                return (soon(b) - soon(a)) || (soon(a) && soon(b) ? a.endsAt - b.endsAt : 0) || (order(a.key) - order(b.key));
            });
        for (const g of groups) g.campaigns.sort((x, y) => (x.endAt || Infinity) - (y.endAt || Infinity));
        const lede = live.length
            ? t('{campaigns} running for the games you mine or follow. To find new games, open Live drops.', { campaigns: plural(live.length, 'campaign'), count: live.length })
            : t('Campaigns for the games you mine or follow show up here.');
        let html = pageHead(t('My campaigns'), lede);
        html += `<div class="toolbar">${searchBox('search', ui.search, t('Search your games, campaigns or rewards'))}${seg('platform', ui.platform, [['all', t('All')], ['twitch', 'Twitch'], ['kick', 'Kick']])}</div>`;
        if (!state.games.length) return html + empty('games', t('No games yet'), t('Add games from Live drops and their campaigns show up here.'), `<button class="btn gold" data-nav="drops">${icon('drops')}${t('Open Live drops')}</button>`);
        if (!groups.length) {
            html += empty('campaigns', q ? t('Nothing matches') : t('No campaigns running'), q ? t('Try another search.') : t('None of your games have drops running right now. DropMiner starts earning as soon as one does.'), q ? '' : `<button class="btn" data-nav="drops">${icon('drops')}${t('Browse Live drops')}</button>`);
        } else {
            html += `<div class="masonry">${groups.map(g => {
                const isMined = mined.has(g.key);
                const platforms = [...new Set(g.campaigns.map(c => c.platform))];
                return `<article class="game-panel ${isMined ? 'is-mined' : ''}">
                    <header class="game-head">
                        <div class="game-art">${img(g.art || boxArt(g.name), '', 'game')}</div>
                        <div><h3 class="game-name">${esc(g.name)}${platforms.map(plat).join('')}</h3>${linkMini(linkInfo(g.campaigns))}</div>
                        <div class="game-head-actions">${mineButton(g.name, isMined, allDone(g.campaigns))}${bellButton(g.name, notify.has(g.key))}<button class="icon-btn sm" title="${t('Open details')}" data-act="open-game"data-key="${g.key}">${icon('right')}</button></div>
                    </header>
                    ${g.campaigns.map(c => campaignBlock(c, platforms.length > 1)).join('')}
                </article>`;
            }).join('')}</div>`;
        }
        const liveKeys = new Set(live.map(c => gameKey(c.game.name)));
        const quiet = state.games.filter(g => !liveKeys.has(g.key));
        if (quiet.length && !q) html += `<div class="no-drops">${icon('clock')}<span>${t('No drops right now for')}</span>${quiet.map(g => `<span class="chip">${esc(g.name)}</span>`).join('')}</div>`;
        return html;
    },

    inventory() {
        const sections = state.inventory || [];
        const q = ui.invSearch.trim().toLowerCase();
        const built = sections.map(section => {
            const items = [...section.items];
            for (const c of state.claims.filter(x => x.accountId === section.accountId)) {
                if (!items.some(i => i.name === c.reward && (i.game || '') === (c.game || ''))) items.push({ id: `local-${c.at}`, name: c.reward, image: c.image, game: c.game, at: c.at, viaApp: true });
            }
            return { ...section, items };
        });
        const total = built.reduce((n, s) => n + s.items.length, 0);
        let html = pageHead(t('Inventory'), total ? t('{rewards} claimed from drops so far, newest first. Rewards earned in a campaign are never mined twice.', { rewards: plural(total, 'reward') }) : t('Every reward your accounts claim from drops shows up here.'));
        if (!sections.length) return html + empty('inventory', t('No accounts yet'), t('Add an account to see the rewards it has claimed.'), `<button class="btn gold" data-nav="accounts">${icon('accounts')}${t('Go to Accounts')}</button>`);
        const accountOptions = [['all', t('All accounts')], ...built.map(s => [s.accountId, s.login])];
        html += `<div class="toolbar">${searchBox('inv-search', ui.invSearch, t('Search rewards or games'))}${built.length > 1 ? seg('inv-account', ui.invAccount, accountOptions) : ''}</div>`;
        for (const section of built.filter(s => ui.invAccount === 'all' || s.accountId === ui.invAccount)) {
            const filtered = section.items.filter(i => !q || `${i.name} ${i.game || ''}`.toLowerCase().includes(q));
            const byGame = new Map();
            for (const item of filtered) {
                const key = item.game || t('Other rewards');
                if (!byGame.has(key)) byGame.set(key, []);
                byGame.get(key).push(item);
            }
            html += `<section class="inv-account"><header class="inv-account-head">${avatar(section)}<h2>${esc(section.login)}</h2>${plat(section.platform)}<span>${plural(section.items.length, 'reward')}</span></header>`;
            if (!filtered.length) {
                html += `<p class="quiet" style="margin-top:14px">${section.items.length ? t('Nothing matches your search.') : section.platform === 'kick' ? t('Kick doesn’t share a claim history, so rewards DropMiner claims on Kick show up here.') : t('Loading your Twitch inventory.')}</p></section>`;
                continue;
            }
            const games = [...byGame.entries()].sort((a, b) => (b[1][0].at || 0) - (a[1][0].at || 0));
            html += '<div class="inv-games">';
            for (const [game, list] of games) {
                html += `<div class="inv-game"><header class="inv-game-head"><div class="game-art">${img(gameArt(game), '', 'game')}</div><b>${esc(game)}</b><span>${plural(list.length, 'reward')}</span></header>
                    <div class="item-grid" data-pv-group>${list.map(i => `<div class="item" title="${esc(i.name)}" ${pv({ image: i.image, name: i.name, game: i.game, platform: section.platform, state: 'claimed', at: i.at, login: section.login })}>${slot(i.image, 'lg is-claimed', true)}<span class="item-name">${esc(i.name)}</span>
                        <span class="item-date">${i.at ? dateText(i.at) : ''}${i.count > 1 ? ` ×${i.count}` : ''}${i.viaApp ? ` ${t('by DropMiner')}` : ''}</span></div>`).join('')}</div></div>`;
            }
            html += '</div></section>';
        }
        return html;
    },

    games() {
        let html = pageHead(t('My games'), t('DropMiner earns from the first game on this list that still has rewards, then moves down. Drag a game to change the order.'));
        html += `<div class="add-box">${searchBox('game-input', '', t('Search a game to add, for example Fortnite'))}<div class="suggest" id="game-suggest" hidden></div></div>`;
        if (!state.games.length) return html + empty('games', t('No games yet'), t('Search above, or press Add on a game in Live drops.'), `<button class="btn" data-nav="drops">${icon('drops')}${t('Browse Live drops')}</button>`);
        const now = Date.now();
        html += `<div class="order" id="order">${state.games.map((g, i) => {
            const live = state.catalog.filter(c => gameKey(c.game.name) === g.key && isLive(c, now));
            const tw = live.filter(c => c.platform === 'twitch').length, kk = live.filter(c => c.platform === 'kick').length;
            const parts = [tw ? t('{campaigns} on Twitch', { campaigns: plural(tw, 'campaign') }) : '', kk ? t('{campaigns} on Kick', { campaigns: plural(kk, 'campaign') }) : ''].filter(Boolean);
            const status = !live.length ? `${icon('clock')}${t('No drops right now')}`
                : allDone(live) === 'claimed' ? `${icon('checkCircle')}${t('Every reward claimed')}`
                    : allDone(live) ? `${icon('checkCircle')}${t('Nothing left to earn (the rest is already yours)')}`
                    : `${icon('drops')}${parts.length === 2 ? t('{a} and {b}', { a: parts[0], b: parts[1] }) : parts[0]}`;
            return `<div class="order-row ${g.mine ? 'is-mine' : ''}" draggable="true" data-key="${g.key}">
                <span class="drag" title="${t('Drag to reorder')}">${icon('drag')}</span>
                <span class="order-num">${i + 1}</span>
                <div class="order-art">${img(gameArt(g.name), '', 'game')}</div>
                <div><div class="order-name">${esc(g.name)}</div><div class="order-sub">${status}</div>${accountChips(g)}</div>
                <label class="toggle-field"><span>${t('Mine')}</span><span class="switch"><input type="checkbox" data-act="game-mine" data-key="${g.key}" ${g.mine ? 'checked' : ''}><i></i></span></label>
                <label class="toggle-field"><span>${t('Notify')}</span><span class="switch"><input type="checkbox" data-act="game-notify" data-key="${g.key}" ${g.notify ? 'checked' : ''}><i></i></span></label>
                <div class="order-tools">
                    <button class="icon-btn sm" title="${t('Move up')}" data-act="game-up" data-key="${g.key}" ${i === 0 ? 'disabled' : ''}>${icon('up')}</button>
                    <button class="icon-btn sm" title="${t('Move down')}" data-act="game-down" data-key="${g.key}" ${i === state.games.length - 1 ? 'disabled' : ''}>${icon('down')}</button>
                    <button class="icon-btn sm danger" title="${esc(t('Remove {name}', { name: g.name }))}" data-act="game-remove" data-key="${g.key}">${icon('trash')}</button>
                </div></div>`;
        }).join('')}</div>`;
        return html;
    },

    accounts() {
        let html = pageHead(t('Accounts'), t('Each account gets its own private browser profile, so you and your brother can earn at the same time.'));
        html += `<div class="add-row">
            <button class="add-tile twitch" data-act="add-twitch"><span class="add-tile-icon">${icon('plus')}</span><span class="add-tile-text"><b>${t('Add a Twitch account')}</b><small>${t('Log in on twitch.tv, then approve DropMiner')}</small></span></button>
            <button class="add-tile kick" data-act="add-kick"><span class="add-tile-icon">${icon('plus')}</span><span class="add-tile-text"><b>${t('Add a Kick account')}</b><small>${t('Log in on kick.com')}</small></span></button>
        </div>`;
        if (!state.accounts.length) return html;
        html += `<div class="acct-list">${state.accounts.map(a => {
            const m = state.miners.find(x => x.accountId === a.id) || {};
            const message = a.paused ? t('Paused.')
                : m.status === 'MINING' ? (m.game ? t('Earning in {game} on {channel}.', { game: m.game, channel: m.channelDisplay || m.channel || '' }) : t('Earning.'))
                    : m.status === 'LOGIN_REQUIRED' ? t('Logged out. Log in again to keep earning.')
                        : (!m.messageKey && (!m.message || m.message === 'Nothing to mine') ? t('Nothing to earn right now.') : minerMessage(m));
            const connections = a.platform !== 'twitch' ? ''
                : m.connections ? `<div class="conn">${icon('link')}<span>${t('Linked on Twitch:')}</span>${m.connections.linked.length ? m.connections.linked.map(n => `<span class="conn-chip">${esc(n)}</span>`).join('') : `<span>${t('nothing yet')}</span>`}</div>`
                    : `<div class="conn">${icon('progress')}<span>${t('Reading your Twitch connections…')}</span></div>`;
            return `<section class="acct">${avatar(a, 'lg')}
                <div><div class="acct-name"><b>${esc(a.login)}</b>${plat(a.platform)}${statusPill(m.status, a.paused)}</div>
                    <p class="acct-msg">${esc(message)}</p>
                    <div class="acct-meta"><span>${icon('calendar')}${t('Added {date}', { date: dateText(a.addedAt) })}</span>${a.platform === 'twitch' ? `<span>${icon('shield')}${t('Login token encrypted by Windows')}</span>` : ''}</div>
                    ${connections}</div>
                <div class="acct-actions">
                    <button class="btn sm" data-act="pause" data-id="${a.id}" data-v="${a.paused ? '0' : '1'}">${icon(a.paused ? 'play' : 'pause')}${a.paused ? t('Resume') : t('Pause')}</button>
                    <button class="btn sm" data-act="refresh" data-id="${a.id}">${icon('refresh')}${t('Check now')}</button>
                    <button class="btn sm" data-act="relogin" data-id="${a.id}" data-platform="${a.platform}">${icon('login')}${t('Log in again')}</button>
                    <button class="btn sm danger" data-act="remove" data-id="${a.id}" data-login="${esc(a.login)}">${icon('trash')}${t('Remove')}</button>
                </div></section>`;
        }).join('')}</div>`;
        return html;
    },

    notifications() {
        const s = state.settings;
        return pageHead(t('Notifications'), t('Choose what DropMiner tells you about, on this PC and in Discord.')) + `
        <section class="group">
            <header class="group-head"><span class="group-icon">${icon('webhook')}</span><div><h3>Discord</h3><p>${t('Posts drops and claims in a channel of your server, in the same style as your Drop Notifier bot.')}</p></div></header>
            <div class="row stack"><div class="row-text"><b>${t('Webhook link')}</b><span>${t('In Discord: Server settings, Integrations, Webhooks, New webhook, then Copy webhook URL.')}</span></div>
                <div class="field"><input class="field-input" id="webhook" type="${ui.showWebhook ? 'text' : 'password'}" placeholder="https://discord.com/api/webhooks/…" value="${esc(s.discordWebhook)}" spellcheck="false">
                    <button class="icon-btn" data-act="toggle-webhook" title="${ui.showWebhook ? t('Hide the link') : t('Show the link')}">${icon(ui.showWebhook ? 'eyeOff' : 'eye')}</button>
                    <button class="btn" data-act="save-webhook">${t('Save')}</button><button class="btn gold" data-act="test-webhook">${icon('send')}${t('Send test')}</button></div></div>
            <div class="row stack"><div class="row-text"><b>${t('Ping when new drops arrive')}</b><span>${esc(t('Optional. Use <@&ROLE_ID> for a role, or @everyone. Leave it empty for no ping.'))}</span></div>
                <div class="field"><input class="field-input" id="mention" placeholder="<@&123456789012345678>" value="${esc(s.discordMention)}" spellcheck="false"><button class="btn" data-act="save-mention">${t('Save')}</button></div></div>
        </section>
        <section class="group">
            <header class="group-head"><span class="group-icon">${icon('bellRing')}</span><div><h3>${t('What to tell you')}</h3><p>${t('These go to Discord and to Windows.')}</p></div></header>
            ${toggleRow('notifyNewCampaigns', 'drops', 'New drops for your games', 'When a game you follow with the bell gets new drops on Twitch or Kick.')}
            ${toggleRow('notifyClaims', 'gem', 'Reward claimed', 'Every time a reward is claimed for one of your accounts.')}
            ${toggleRow('notifyEndingSoon', 'fire', 'Ending soon', 'A campaign you follow ends within 24 hours and still has rewards left.')}
            ${toggleRow('notifyAccountProblems', 'userAlert', 'Account needs attention', 'When an account is logged out and needs you to log in again.')}
            ${toggleRow('expireDiscordMessages', 'webhook', 'Mark ended drops in Discord', 'Turns the Discord message grey with “Drop expired” when a campaign ends, like the bot does.')}
        </section>
        <section class="group">
            <header class="group-head"><span class="group-icon">${icon('monitor')}</span><div><h3>${t('On this PC')}</h3><p>${t('Pop-ups in the corner of your screen. Click one to open DropMiner.')}</p></div></header>
            ${toggleRow('desktopNotify', 'bell', 'Windows notifications', 'Show the same events as Windows notifications.')}
        </section>`;
    },

    free() {
        const f = state.freebies;
        const lede = t('Paid games you can claim for free right now, straight from the store. Claim one before the offer ends and it’s yours to keep forever.');
        const actions = f?.on ? `<button class="btn ghost" data-act="free-refresh">${icon('refresh')}${t('Check now')}</button>` : '';
        let html = pageHead(t('Free games'), lede, actions);
        if (!f?.on || !f.updatedAt) return html + freeOffOrEmpty(f, t('No free games right now'));
        html += `<div class="toolbar">${seg('free-quality', state.settings.freeQuality, [['good', t('Good games')], ['great', t('Great only')], ['off', t('Show all')]])}</div>`;
        if (f.error === 'offline') html += notice('ember', t('Couldn’t check for new free games. Showing the last list.'));
        html += f.games.length
            ? `<div class="free-grid">${f.games.map(freeCard).join('')}</div>`
            : empty('gift', t('No free games right now'), t('Nothing right now. DropMiner checks again every 30 minutes and tells you when something new shows up.'));
        if (f.filtered?.length) {
            const why = { rating: t('Mostly bad reviews'), few: t('Too few reviews'), cheap: t('Very low value, no rating') };
            html += `<button class="linkish free-more" data-act="free-show-filtered">${icon(ui.freeShowFiltered ? 'up' : 'down')}${t('Hidden by the quality filter ({n})', { n: f.filtered.length })}</button>`;
            if (ui.freeShowFiltered) {
                html += `<div class="free-hidden-list">${f.filtered.map(item => `<div class="free-hidden-row"><span>${esc(item.title)}</span><em>${why[item.why] || ''}</em>
                    <button class="btn sm ghost" data-act="free-open" data-id="${esc(item.id)}">${icon('external')}${t('Get it anyway')}</button></div>`).join('')}</div>`;
            }
        }
        if (f.keys?.length) {
            html += `<h2 class="section-title">${icon('link')}${t('Game keys from partner sites')}</h2>
                <p class="quiet free-section-lede">${t('Get the key on the partner site, then redeem it in the launcher. You can turn these off in Settings.')}</p>
                <div class="free-grid">${f.keys.map(freeCard).join('')}</div>`;
        } else if (f.keysHidden) {
            html += `<div class="free-keys-hint">${icon('link')}<span>${t('{n} more free games come as keys from partner sites like Alienware Arena or Fanatical.', { n: f.keysHidden })}</span>
                <button class="btn sm" data-act="free-keys-on">${t('Show game keys')}</button></div>`;
        }
        html += hiddenByYou(f, 'game');
        if (f.upcoming?.length) {
            html += `<h2 class="section-title">${icon('calendar')}${t('Free next on Epic')}</h2><div class="free-next">${f.upcoming.map(u => `
                <div class="free-next-card">${img(u.image, '', 'games')}<div><b>${esc(u.title)}</b><span>${t('Free from {date}', { date: dateText(u.startsAt) })}${u.worth ? ` · <s dir="ltr">${money(u.worth)}</s>` : ''}</span></div></div>`).join('')}</div>`;
        }
        return html + freeCredit(f);
    },

    giveaways() {
        const f = state.freebies;
        const lede = t('Free skins, in-game items, DLC and betas from official stores, publishers and partners. Giveaways for your games come first.');
        const actions = f?.on ? `<button class="btn ghost" data-act="free-refresh">${icon('refresh')}${t('Check now')}</button>` : '';
        let html = pageHead(t('Giveaways'), lede, actions);
        if (!f?.on || !f.updatedAt) return html + freeOffOrEmpty(f, t('No giveaways right now'));
        const all = f.giveaways || [];
        const count = sub => all.filter(i => i.sub === sub).length;
        html += `<div class="toolbar">${seg('give-type', ui.giveType, [['all', t('All'), all.length], ['item', t('Skins & items'), count('item')], ['dlc', 'DLC', count('dlc')], ['beta', t('Betas'), count('beta')]].filter(([v, , n]) => v === 'all' || n || ui.giveType === v))}</div>`;
        const shown = ui.giveType === 'all' ? all : all.filter(i => i.sub === ui.giveType);
        const mine = shown.filter(i => i.mine), rest = shown.filter(i => !i.mine);
        if (!shown.length) html += empty('gift', t('No giveaways right now'), t('Nothing right now. DropMiner checks again every 30 minutes and tells you when something new shows up.'));
        if (mine.length) html += `<h2 class="section-title">${icon('crown')}${t('For your games')}</h2><div class="free-grid">${mine.map(giveCard).join('')}</div>`;
        if (rest.length) html += `${mine.length ? `<h2 class="section-title">${icon('sparkle')}${t('Everything else')}</h2>` : ''}<div class="free-grid">${rest.map(giveCard).join('')}</div>`;
        return html + hiddenByYou(f, 'loot') + freeCredit(f);
    },

    settings() {
        const lang = t.lang;
        const updates = updatesGroup();
        return pageHead(t('Settings'), t('How DropMiner runs on this PC.')) + `
        <section class="group">
            <header class="group-head"><span class="group-icon">${icon('language')}</span><div><h3>${t('Language')}</h3><p>${t('The language of DropMiner, its notifications and Discord messages.')}</p></div></header>
            <div class="lang-row" role="radiogroup" aria-label="${t('Language')}">${window.I18N.LANGS.map(l => `<button class="lang-opt ${l.code === lang ? 'is-on' : ''}" role="radio" aria-checked="${l.code === lang}" lang="${l.code}" dir="${l.dir}" data-act="language" data-v="${l.code}"><span class="lang-name">${l.name}</span>${l.code === lang ? icon('checkCircle') : ''}</button>`).join('')}</div>
        </section>
        ${updates}
        ${freebiesGroup()}
        <section class="group">
            <header class="group-head"><span class="group-icon">${icon('power')}</span><div><h3>${t('Startup')}</h3><p>${t('DropMiner can start by itself so you never miss drops.')}</p></div></header>
            ${toggleRow('launchAtStartup', 'startup', 'Start with Windows', 'Opens hidden in the tray when you log in to Windows. Works in the installed app.')}
            ${startupNote()}
            ${toggleRow('keepAwake', 'bolt', 'Keep the PC awake while earning', 'Stops Windows from going to sleep while an account is earning drops. The screen can still turn off.')}
            ${toggleRow('startMinimized', 'windows', 'Start in the tray', 'Opens in the background instead of showing this window.')}
            ${toggleRow('closeToTray', 'close', 'Keep earning when the window is closed', 'Closing the window keeps DropMiner running in the tray. Quit from the tray icon.')}
        </section>
        <section class="group">
            <header class="group-head"><span class="group-icon">${icon('fire')}</span><div><h3>${t('Mining order')}</h3><p>${t('Which drops DropMiner earns first.')}</p></div></header>
            ${toggleRow('autoClaim', 'gem', 'Claim rewards automatically', 'On: DropMiner claims each reward the moment it’s ready. Off: it still earns them, then waits for you to press Claim now on the Mining page (or claim them on twitch.tv/drops/inventory or kick.com).')}
            ${toggleRow('endingSoonFirst', 'clock', 'Do drops that end soon first', 'If a campaign for one of your games ends within 24 hours and can still be finished, DropMiner earns it before anything else, as long as someone is live. Otherwise it follows the order on My games.')}
        </section>
        <section class="group">
            <header class="group-head"><span class="group-icon">${icon('eyeOff')}</span><div><h3>${t('How watching works')}</h3><p>${t('What DropMiner does for each account in the background.')}</p></div></header>
            <div class="facts">
                <div class="fact">${icon('tv')}<div><b>${t('A real, hidden player')}</b><span>${t('Each account plays the stream muted at the lowest quality in a window you never see, like a muted tab left open.')}</span></div></div>
                <div class="fact">${icon('gem')}<div><b>${t('Claims by itself')}</b><span>${t('When a reward is ready, DropMiner claims it, the same as pressing Claim on the Inventory page.')}</span></div></div>
                <div class="fact">${icon('shield')}<div><b>${t('Your passwords stay yours')}</b><span>${t('You log in on the real Twitch and Kick pages. Twitch tokens are encrypted by Windows.')}</span></div></div>
                <div class="fact">${icon('alert')}<div><b>${t('One small risk')}</b><span>${t('Twitch and Kick don’t officially allow automated drops. Keep it to your own accounts.')}</span></div></div>
            </div>
        </section>
        <section class="group">
            <header class="group-head"><span class="group-icon">${icon('folder')}</span><div><h3>${t('Data')}</h3><p>${t('Settings, accounts and logs are kept in your Windows user folder.')}</p></div></header>
            <div class="row"><div class="row-text"><b>${t('Open the data folder')}</b><span dir="ltr">DropMiner ${esc(state.version || APP_VERSION)}</span></div><button class="btn" data-act="open-data">${icon('folder')}${t('Open folder')}</button></div>
        </section>`;
    },

    logs() {
        const shown = logs.filter(l => ui.logLevel === 'all' || l.level === ui.logLevel || (ui.logLevel === 'warn' && l.level === 'error'));
        return pageHead(t('Logs'), t('Everything DropMiner does, newest at the bottom. Send these if something looks wrong.'), `<button class="btn" data-act="export-logs">${icon('folder')}${t('Save logs to a file')}</button>`)
            + `<div class="toolbar">${seg('loglevel', ui.logLevel, [['all', t('Everything')], ['info', t('Info')], ['warn', t('Problems')], ['debug', t('Details')]])}</div>
            <div class="console" id="logbox" dir="ltr">${shown.map(logLine).join('')}</div>`;
    }
};

/** Patch notes from GitHub (Discord-style text): bullets and **bold**, everything else escaped. */
function notesHtml(text) {
    const lines = String(text || '').replace(/\r/g, '').split('\n').map(l => l.trim()).filter(Boolean).slice(0, 40);
    const inline = l => esc(l).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/__(.+?)__/g, '<b>$1</b>');
    let html = '', list = false;
    for (const line of lines) {
        const bullet = line.match(/^(?:[-*•]|\d+\.)\s+(.*)$/);
        if (bullet) { if (!list) { html += '<ul>'; list = true; } html += `<li>${inline(bullet[1])}</li>`; continue; }
        if (list) { html += '</ul>'; list = false; }
        html += /^#+\s/.test(line) ? `<h5>${inline(line.replace(/^#+\s*/, ''))}</h5>` : `<p>${inline(line)}</p>`;
    }
    return html + (list ? '</ul>' : '');
}

function updatesGroup() {
    const u = state.update || { status: 'off' };
    const version = state.version || APP_VERSION;
    const pct = Math.round((u.progress || 0) * 100);
    const line = {
        off: t('Automatic updates are not set up in this copy of DropMiner.'),
        idle: t('DropMiner checks for a new version when it starts and every few hours.'),
        checking: t('Checking for updates…'),
        latest: t('You have the latest version. Checked {time}.', { time: `<span data-ago="${u.checkedAt || ''}"></span>` }),
        available: t('DropMiner {version} is ready to install.', { version: `<strong>${esc(u.version)}</strong>` }),
        downloading: t('Downloading the update: {pct}%', { pct }),
        installing: t('Starting the installer. DropMiner closes and reopens updated.'),
        error: t('Couldn’t check for updates. Check your internet and try again.')
    }[u.status] || '';
    const button = u.status === 'available'
        ? `<button class="btn gold" data-act="update-install">${icon('download')}${t('Download and install')}</button>`
        : u.status === 'off' ? ''
            : `<button class="btn" data-act="update-check" ${u.status === 'checking' || u.status === 'downloading' || u.status === 'installing' ? 'disabled' : ''}>${icon('update')}${t('Check for updates')}</button>`;
    return `<section class="group ${u.status === 'available' ? 'has-update' : ''}" id="updates">
        <header class="group-head"><span class="group-icon">${icon('update')}</span><div><h3>${t('Updates')}</h3><p>${t('New versions come with their patch notes. Your accounts and settings are kept.')}</p></div></header>
        <div class="row"><div class="row-text"><b>${t('Version {version}', { version: esc(version) })}</b><span>${line}</span></div>${button}</div>
        ${u.status === 'downloading' ? `<div class="update-progress"><div class="pv-bar"><i style="width:${pct}%"></i></div></div>` : ''}
        ${u.status === 'available' && u.notes ? `<div class="update-notes"><h4>${t('What’s new in {version}', { version: esc(u.version) })}</h4>${notesHtml(u.notes)}</div>` : ''}
    </section>`;
}

/** Under "Start with Windows": whether Windows will really start DropMiner. */
function startupNote() {
    const s = state.startup;
    if (!state.settings.launchAtStartup || !['ok', 'blocked', 'missing'].includes(s)) return '';
    if (s === 'ok') return `<div class="row-note ok">${icon('checkCircle')}<span>${t('Windows will start DropMiner when you log in.')}</span></div>`;
    if (s === 'blocked') {
        return `<div class="row-note warn">${icon('alertCircle')}<span>${t('Windows has turned DropMiner off in its startup apps, so it won’t start by itself.')}</span>
            <button class="btn sm" data-act="startup-settings">${icon('external')}${t('Open startup apps')}</button></div>`;
    }
    return `<div class="row-note warn">${icon('alertCircle')}<span>${t('DropMiner couldn’t add itself to Windows startup. Turn this off and on again.')}</span></div>`;
}

function toggleRow(key, ic, title, text) {
    return `<label class="row"><span class="row-icon">${icon(ic)}</span><span class="row-text"><b>${t(title)}</b><span>${t(text)}</span></span>
        <span class="switch"><input type="checkbox" data-act="setting" data-key="${key}" ${state.settings[key] ? 'checked' : ''}><i></i></span></label>`;
}
function logLine(l) {
    return `<div class="log-line ${l.level}"><span class="log-time">${new Date(l.t).toLocaleTimeString([], { hour12: false })}</span><span class="log-level">${l.level}</span><span class="log-scope">${esc(l.scope)}</span><span class="log-msg">${esc(l.message)}</span></div>`;
}

// ---- smooth updates ------------------------------------------------------------------
// Instead of rebuilding the page on every update, only what changed is patched. Elements stay in place,
// so progress bars and rings glide to their new values, hover states and scroll positions are kept.
function morphChildren(from, to) {
    const a = [...from.childNodes];
    const b = [...to.childNodes];
    for (let i = 0; i < b.length; i++) {
        if (i >= a.length) from.appendChild(b[i]);
        else morphNode(a[i], b[i]);
    }
    for (let i = b.length; i < a.length; i++) a[i].remove();
}
function morphNode(from, to) {
    if (from.nodeType !== to.nodeType || from.nodeName !== to.nodeName
        || (from.nodeType === 1 && (from.dataset.key || '') !== (to.dataset.key || ''))) {
        from.replaceWith(to);
        return;
    }
    if (from.nodeType !== 1) {
        if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue;
        return;
    }
    let same = true;
    for (const attr of [...from.attributes]) if (!to.hasAttribute(attr.name)) { from.removeAttribute(attr.name); same = false; }
    for (const attr of [...to.attributes]) if (from.getAttribute(attr.name) !== attr.value) { from.setAttribute(attr.name, attr.value); same = false; }
    if (from.tagName === 'INPUT') {
        if (document.activeElement !== from && from.value !== to.value) from.value = to.value;
        if (from.checked !== to.checked) from.checked = to.checked;
        return;
    }
    if (from.tagName === 'IMG') return;
    // Live counters ("in 3 min") are filled every second by tick(); leave their text alone.
    if (same && (from.hasAttribute('data-left') || from.hasAttribute('data-ago') || from.hasAttribute('data-miner'))) return;
    morphChildren(from, to);
}
function morph(container, html) {
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    morphChildren(container, tpl.content);
}

// ---- rendering ---------------------------------------------------------------------
let renderedPage = null;
function render(force = false) {
    if (!state) return;
    const active = document.activeElement;
    const typing = active && content.contains(active) && /INPUT|TEXTAREA|SELECT/.test(active.tagName) && active.type !== 'checkbox';
    if (!force && typing) { safely(renderChrome); tick(); return; }
    let body;
    try {
        body = pages[page]();
    } catch (error) {
        // One page with unexpected data must not blank the whole app: show a note, keep the menu working.
        report(`Page "${page}": ${error.stack || error}`);
        body = empty('alert', t('This page couldn’t be shown'), t('Something unexpected came from Twitch or Kick. Try another page, or wait a minute.'));
    }
    const html = `<div class="page page-${page}">${body}</div>`;
    if (renderedPage !== page) {
        // A new page: build it fresh and let it fade in.
        content.innerHTML = html;
        content.firstElementChild?.classList.add('page-enter');
        renderedPage = page;
        lastHtml = html;
        afterRender();
    } else if (force || html !== lastHtml) {
        morph(content, html);
        lastHtml = html;
        afterRender();
    }
    safely(renderDrawer);
    safely(renderChrome);
    tick();
    freshSince = null;
}

function safely(fn) {
    try { fn(); } catch (error) { report(`${fn.name}: ${error.stack || error}`); }
}

function afterRender() {
    for (const fill of $$('.track-fill[data-track]')) {
        const key = fill.dataset.track;
        if (grownTracks.has(key)) continue;
        grownTracks.add(key);
        requestAnimationFrame(() => requestAnimationFrame(() => { fill.style.width = `${fill.dataset.p}%`; }));
    }
    if (page === 'logs') { const box = $('#logbox'); if (box) box.scrollTop = box.scrollHeight; }
    if (page === 'games') setupDragging();
}

function renderChrome() {
    const accounts = state.accounts;
    const mining = state.miners.filter(m => m.status === 'MINING' && !accounts.find(a => a.id === m.accountId)?.paused);
    $('#titlebar-status').innerHTML = mining.length
        ? `<span class="pulse"></span>${t('Earning on {n} of {total}', { n: mining.length, total: plural(accounts.length, 'account'), count: accounts.length })}${mining.length === 1 && mining[0].game ? `, ${esc(mining[0].game)}` : ''}`
        : `<span class="pulse off"></span>${accounts.length ? t('Not earning right now') : t('No accounts yet')}`;
    const liveGames = new Set(state.catalog.filter(c => isLive(c)).map(c => gameKey(c.game.name))).size;
    $('#count-drops').textContent = liveGames || '';
    const f = state.freebies;
    $('#rail-free').hidden = !f?.on;
    $('#count-free').textContent = f?.on ? ((f.games || []).filter(x => !x.claimed).length || '') : '';
    $('#count-give').textContent = f?.on ? ((f.giveaways || []).filter(x => !x.claimed && x.mine).length || '') : '';
    if (!f?.on && (page === 'free' || page === 'giveaways')) { /* stays: the page itself offers to turn it on */ }
    const u = state.update;
    const version = `DropMiner ${esc(state.version || APP_VERSION)}`;
    $('#rail-version').innerHTML = u?.status === 'available'
        ? `<button class="rail-update" data-nav="settings" title="${t('Open Settings to install it')}">${icon('update')}<span>${t('Update ready')}</span><em>${esc(u.version)}</em></button><span>${version}</span>`
        : version;
    for (const button of $$('.nav')) button.classList.toggle('is-active', button.dataset.page === page);
}

function tick() {
    const now = Date.now();
    for (const el of $$('[data-left]')) {
        const end = Number(el.dataset.left);
        el.textContent = end ? dur(end - now) : '';
    }
    for (const el of $$('[data-ago]')) el.textContent = ago(Number(el.dataset.ago));
    for (const el of $$('[data-miner]')) {
        const [id, field] = el.dataset.miner.split(':');
        const m = state?.miners.find(x => x.accountId === id);
        if (!m) continue;
        if (field === 'next') {
            const left = (m.nextCheck || 0) - now;
            el.textContent = left > 1000 ? t('in {time}', { time: dur(left) }) : t('now');
        } else {
            el.textContent = ago(m[field]);
        }
    }
}
setInterval(() => safely(tick), 1000);

function go(next) {
    if (!pages[next]) return;
    page = next;
    closeDrawer(true);
    render(true);
    content.scrollTop = 0;
}

// ---- drawer ------------------------------------------------------------------------
function openDrawer(key) {
    ui.drawerKey = key;
    lastDrawerHtml = '';
    drawerEl.classList.remove('is-closing');
    drawerEl.innerHTML = '<div class="drawer-scrim" data-act="close-drawer"></div><aside class="drawer-panel" role="dialog" aria-modal="true"><div id="drawer-content"></div></aside>';
    drawerEl.hidden = false;
    renderDrawer();
    tick();
    drawerEl.querySelector('.drawer-close')?.focus();
}
function closeDrawer(instant = false) {
    if (!ui.drawerKey) return;
    ui.drawerKey = null;
    lastDrawerHtml = '';
    if (instant) { drawerEl.hidden = true; drawerEl.innerHTML = ''; return; }
    drawerEl.classList.add('is-closing');
    setTimeout(() => { if (!ui.drawerKey) { drawerEl.hidden = true; drawerEl.innerHTML = ''; drawerEl.classList.remove('is-closing'); } }, 190);
}
function renderDrawer() {
    if (!ui.drawerKey) return;
    const html = drawerHtml();
    const target = $('#drawer-content');
    if (target && html !== lastDrawerHtml) {
        if (lastDrawerHtml) morph(target, html); else target.innerHTML = html;
        lastDrawerHtml = html;
    }
}

// ---- add-game search -----------------------------------------------------------------
const POPULAR = ['Fortnite', 'Rust', 'VALORANT', 'Counter-Strike', 'Dota 2', 'Overwatch 2', 'Apex Legends', 'Call of Duty: Warzone',
    'Marvel Rivals', 'Rainbow Six Siege', 'Battlefield 6', 'THE FINALS', 'Escape from Tarkov', 'Warframe', 'Destiny 2',
    'World of Tanks', 'World of Warships', 'League of Legends', 'Teamfight Tactics', 'Deadlock', 'PUBG: BATTLEGROUNDS',
    'Genshin Impact', 'Honkai: Star Rail', 'Zenless Zone Zero', 'Minecraft', 'Grand Theft Auto V', 'Albion Online',
    'Black Desert', 'Brawlhalla', 'Lost Ark', 'Path of Exile 2', 'Diablo IV', 'World of Warcraft', 'Hearthstone',
    'Rocket League', 'Dead by Daylight', 'Sea of Thieves', 'Smite 2', 'Delta Force', 'Arena Breakout: Infinite',
    'Once Human', 'Throne and Liberty', 'Wuthering Waves', 'Naraka: Bladepoint', 'Hunt: Showdown 1896', 'ARC Raiders'];

function gameSuggestions(query) {
    const q = gameKey(query);
    const added = new Set(state.games.map(g => g.key));
    const map = new Map();
    for (const c of state.catalog.filter(c => isLive(c))) {
        const key = gameKey(c.game.name);
        const item = map.get(key) || { name: c.game.name, art: c.game.image, twitch: 0, kick: 0 };
        item[c.platform] += 1;
        if (!item.art && c.game.image) item.art = c.game.image;
        map.set(key, item);
    }
    for (const name of POPULAR) {
        const key = gameKey(name);
        if (!map.has(key)) map.set(key, { name, art: null, twitch: 0, kick: 0 });
    }
    let list = [...map.entries()].map(([key, item]) => ({ key, ...item, added: added.has(key) }));
    if (q) {
        const plain = query.trim().toLowerCase();
        list = list.filter(item => item.key.includes(q) || item.name.toLowerCase().includes(plain))
            .sort((a, b) => (b.key.startsWith(q) - a.key.startsWith(q)) || (b.twitch + b.kick) - (a.twitch + a.kick) || a.name.localeCompare(b.name));
    } else {
        list.sort((a, b) => (b.twitch + b.kick) - (a.twitch + a.kick) || a.name.localeCompare(b.name));
    }
    list = list.slice(0, 8);
    if (q && !list.some(item => item.key.startsWith(q))) list.push({ key: q, name: query.trim(), art: null, twitch: 0, kick: 0, custom: true, added: added.has(q) });
    return list;
}

function renderSuggestions() {
    const box = $('#game-suggest');
    const input = $('#game-input');
    if (!box || !input) return;
    const list = gameSuggestions(input.value);
    ui.suggest = list;
    ui.suggestIndex = Math.max(0, Math.min(ui.suggestIndex || 0, list.length - 1));
    box.innerHTML = list.map((item, i) => {
        const sub = item.twitch || item.kick
            ? `${t('Drops now')} ${item.twitch ? plat('twitch') : ''}${item.kick ? plat('kick') : ''}`
            : item.custom ? `<span id="sg-check">${t('Checking “{name}” on Twitch', { name: esc(item.name) })}</span>` : t('No drops right now. You’ll be told when they start.');
        return `<div class="sg ${i === ui.suggestIndex ? 'is-sel' : ''}" data-act="pick-game" data-i="${i}">
            <div class="sg-art">${img(bigArt(item.art || boxArt(item.name)), '', 'game')}</div>
            <div><div class="sg-name">${esc(item.name)}</div><div class="sg-sub">${sub}</div></div>
            ${item.added ? `<span class="done-tag">${icon('checkCircle')}${t('Added')}</span>` : `<span class="btn sm gold">${icon('plus')}${t('Add')}</span>`}</div>`;
    }).join('') || `<div class="sg-empty">${t('Type a game name')}</div>`;
    box.hidden = false;
    const custom = list.find(item => item.custom);
    if (custom) checkGameName(custom.name);
}

let checkTimer = null;
function checkGameName(name) {
    clearTimeout(checkTimer);
    checkTimer = setTimeout(async () => {
        const result = await api.lookupGame(name).catch(() => null);
        const el = $('#sg-check');
        if (!el || !result) return;
        el.textContent = result.found === true ? t('“{name}” exists on Twitch', { name }) : result.found === false ? t('“{name}” wasn’t found on Twitch. Check the spelling.', { name }) : t('Add “{name}”', { name });
    }, 450);
}

async function pickGame(item) {
    if (!item) return;
    if (item.added) { toast(t('{name} is already in your list.', { name: item.name })); return; }
    const ok = await run(api.addGame(item.name));
    if (ok === null) return;
    toast(t('{name} added. DropMiner mines it on Twitch and Kick and tells you about new drops.', { name: item.name }));
    state = await api.state();
    ui.suggestIndex = 0;
    render(true);
    const input = $('#game-input');
    if (input) input.focus();
}

// ---- drag to reorder (My games) ------------------------------------------------------
let dragKey = null;
function setupDragging() {
    const list = $('#order');
    if (!list) return;
    list.addEventListener('dragstart', event => {
        const row = event.target.closest('.order-row');
        if (!row) return;
        dragKey = row.dataset.key;
        row.classList.add('is-dragging');
        event.dataTransfer.effectAllowed = 'move';
    });
    list.addEventListener('dragend', () => {
        dragKey = null;
        $$('.order-row').forEach(r => r.classList.remove('is-dragging', 'drop-above', 'drop-below'));
    });
    list.addEventListener('dragover', event => {
        const row = event.target.closest('.order-row');
        if (!row || !dragKey) return;
        event.preventDefault();
        const below = event.clientY > row.getBoundingClientRect().top + row.offsetHeight / 2;
        $$('.order-row').forEach(r => r.classList.remove('drop-above', 'drop-below'));
        if (row.dataset.key !== dragKey) row.classList.add(below ? 'drop-below' : 'drop-above');
    });
    list.addEventListener('drop', async event => {
        const row = event.target.closest('.order-row');
        if (!row || !dragKey) return;
        event.preventDefault();
        const keys = state.games.map(g => g.key);
        const from = keys.indexOf(dragKey);
        let to = keys.indexOf(row.dataset.key);
        const below = event.clientY > row.getBoundingClientRect().top + row.offsetHeight / 2;
        if (below) to += 1;
        if (to > from) to -= 1;
        const key = dragKey;
        dragKey = null;
        const steps = to - from;
        for (let i = 0; i < Math.abs(steps); i++) await api.moveGame(key, Math.sign(steps));
    });
}

// ---- accounts / login ------------------------------------------------------------------
function setSteps(platform, active) {
    const steps = platform === 'kick' ? ['Log in on Kick'] : ['Log in on Twitch', 'Approve DropMiner'];
    $('#login-steps').innerHTML = steps.map((text, i) => `<li class="step ${i < active ? 'is-done' : i === active ? 'is-active' : ''}"><span class="step-n">${i < active ? icon('check') : i + 1}</span>${t(text)}</li>`).join('');
}
async function addAccount(platform, existingId) {
    const modal = $('#login-modal');
    const existing = existingId ? state.accounts.find(a => a.id === existingId) : null;
    modal.dataset.platform = platform;
    $('#login-title').textContent = existing ? t('Log in again as {login}', { login: existing.login }) : t('Add a {platform} account', { platform: platName(platform) });
    $('#login-text').textContent = t('Opening the login window…');
    $('#login-code').hidden = true;
    setSteps(platform, 0);
    modal.hidden = false;
    const account = await run(api.addAccount(platform, existingId));
    modal.hidden = true;
    if (account) toast(t('{login} is ready. DropMiner starts earning on it now.', { login: account.login }));
}

// ---- actions ---------------------------------------------------------------------------
const actions = {
    'add-twitch': () => addAccount('twitch'),
    'add-kick': () => addAccount('kick'),
    relogin: el => addAccount(el.dataset.platform, el.dataset.id),
    remove: el => { if (confirm(t('Remove {login}? DropMiner signs it out and stops earning on it.', { login: el.dataset.login }))) run(api.removeAccount(el.dataset.id), t('{login} removed.', { login: el.dataset.login })); },
    pause: el => run(api.pauseAccount(el.dataset.id, el.dataset.v === '1')),
    view: el => run(api.viewStream(el.dataset.id, el.dataset.v === '1')),
    'free-open': async el => {
        const result = await run(api.openFreebie(el.dataset.id));
        if (result?.ok) toast(result.via === 'steam' ? t('Opened in Steam') : result.via === 'epic' ? t('Opened in the Epic Games launcher') : result.via === 'xbox' ? t('Opened in the Microsoft Store') : t('Opened in your browser'));
        else if (result) toast(t('This giveaway can’t be opened right now.'), 'err');
    },
    'free-mark': el => run(api.markFreebie(el.dataset.id, el.dataset.v)),
    'free-steps': el => { const id = el.dataset.id; ui.freeSteps.has(id) ? ui.freeSteps.delete(id) : ui.freeSteps.add(id); render(); },
    'free-show-filtered': () => { ui.freeShowFiltered = !ui.freeShowFiltered; render(); },
    'free-show-hidden': () => { ui.freeShowHidden = !ui.freeShowHidden; render(); },
    'free-quality': el => run(api.saveSettings({ freeQuality: el.dataset.v })),
    'give-type': el => { ui.giveType = el.dataset.v; render(); },
    'free-refresh': async () => { await run(api.refreshFreebies()); toast(t('Checked for free stuff.')); },
    'free-enable': () => run(api.saveSettings({ freebies: true })),
    'free-keys-on': () => run(api.saveSettings({ freeKeys: true })),
    'setting-flip': el => run(api.saveSettings({ [el.dataset.key]: !state.settings[el.dataset.key] })),
    'startup-settings': () => run(api.openStartupSettings()),
    'pause-all': async el => {
        const paused = el.dataset.v === '1';
        for (const a of state.accounts) await api.pauseAccount(a.id, paused);
        toast(paused ? t('Paused all accounts.') : t('Resumed all accounts.'));
    },
    refresh: el => run(api.refreshAccount(el.dataset.id), t('Checking again now.')),
    'claim-ready': async el => {
        el.disabled = true;
        const result = await run(api.claimReady(el.dataset.id));
        el.disabled = false;
        if (!result) return;
        if (result.claimed) toast(t('Claimed {rewards}.', { rewards: plural(result.claimed, 'reward') }), 'claim');
        for (const problem of result.problems) toast(issueText(problem), 'err');
        if (!result.claimed && !result.problems.length) toast(t('Nothing is ready to claim right now.'));
    },
    open: el => api.openExternal(el.dataset.url),
    platform: el => { ui.platform = el.dataset.v; render(true); },
    'drops-platform': el => { ui.dropsPlatform = el.dataset.v; render(true); },
    'drops-sort': el => { ui.dropsSort = el.dataset.v; render(true); },
    'inv-account': el => { ui.invAccount = el.dataset.v; render(true); },
    loglevel: el => { ui.logLevel = el.dataset.v; render(true); },
    'open-game': el => openDrawer(el.dataset.key),
    'close-drawer': () => closeDrawer(),
    'toggle-mine': async el => {
        const key = gameKey(el.dataset.game);
        const game = state.games.find(g => g.key === key);
        if (!game) await run(api.addGame(el.dataset.game), t('{name} added. DropMiner mines it on Twitch and Kick.', { name: el.dataset.game }));
        else await run(api.updateGame(key, { mine: !game.mine }), game.mine ? t('Stopped mining {name}.', { name: game.name }) : t('Mining {name} again.', { name: game.name }));
    },
    'toggle-notify': async el => {
        const key = gameKey(el.dataset.game);
        const game = state.games.find(g => g.key === key);
        if (!game) {
            await run(api.addGame(el.dataset.game));
            await run(api.updateGame(key, { mine: false, notify: true }), t('You’ll be told about new {name} drops.', { name: el.dataset.game }));
        } else {
            await run(api.updateGame(key, { notify: !game.notify }), game.notify ? t('Notifications off for {name}.', { name: game.name }) : t('You’ll be told about new {name} drops.', { name: game.name }));
        }
    },
    'pick-game': el => pickGame(ui.suggest?.[Number(el.dataset.i)]),
    'game-mine': el => run(api.updateGame(el.dataset.key, { mine: el.checked })),
    'game-notify': el => run(api.updateGame(el.dataset.key, { notify: el.checked })),
    pin: async el => {
        const was = (state.queue || []).some(q => q.platform === el.dataset.platform && String(q.campaignId) === el.dataset.id);
        const queue = await run(api.pinCampaign(el.dataset.platform, el.dataset.id));
        if (Array.isArray(queue)) { state.queue = queue; render(); toast(was ? t('Unpinned.') : t('Pinned as #{n} in your queue.', { n: queue.length })); }
    },
    'queue-move': async el => { const q = await run(api.moveQueue(el.dataset.key, Number(el.dataset.v))); if (Array.isArray(q)) { state.queue = q; render(); } },
    'queue-clear': async () => {
        if (!confirm(t('Clear your queue? DropMiner goes back to its normal order.'))) return;
        const q = await run(api.clearQueue()); if (Array.isArray(q)) { state.queue = q; render(); }
    },
    'game-account': el => run(api.setGameForAccount(el.dataset.key, el.dataset.id, el.dataset.on === '1')),
    'game-up': el => run(api.moveGame(el.dataset.key, -1)),
    'game-down': el => run(api.moveGame(el.dataset.key, 1)),
    'game-remove': el => run(api.removeGame(el.dataset.key)),
    setting: el => run(api.saveSettings({ [el.dataset.key]: el.checked })),
    language: async el => {
        if (el.dataset.v === t.lang) return;
        applyLanguage(el.dataset.v);
        await run(api.saveSettings({ language: el.dataset.v }));
    },
    'toggle-webhook': () => {
        const value = $('#webhook')?.value;
        ui.showWebhook = !ui.showWebhook;
        render(true);
        if (value != null) $('#webhook').value = value;
    },
    'save-webhook': () => run(api.saveSettings({ discordWebhook: $('#webhook').value.trim() }), t('Webhook saved.')),
    'save-mention': () => run(api.saveSettings({ discordMention: $('#mention').value.trim() }), t('Ping saved.')),
    'test-webhook': async () => {
        await api.saveSettings({ discordWebhook: $('#webhook').value.trim() });
        const result = await run(api.testDiscord());
        if (result) toast(result.ok ? t('Test message sent. Check your Discord channel.') : t(result.error), result.ok ? 'ok' : 'err');
    },
    'open-data': () => api.openData(),
    'update-check': () => run(api.checkUpdate()),
    'update-install': () => run(api.installUpdate()),
    'export-logs': async () => {
        const result = await run(api.exportLogs());
        if (result?.ok) toast(t('Logs saved to {path}', { path: result.filePath }));
    }
};

document.addEventListener('click', event => {
    if (event.target.closest('[data-pv-close]')) return closePreview();
    const step = event.target.closest('[data-pv-step]');
    if (step) return stepPreview(Number(step.dataset.pvStep));
    const reward = event.target.closest('[data-pv]');
    if (reward && !event.target.closest('#preview')) return openPreview(reward);
    const nav = event.target.closest('.nav');
    if (nav) return go(nav.dataset.page);
    const navButton = event.target.closest('[data-nav]');
    if (navButton) return go(navButton.dataset.nav);
    const el = event.target.closest('[data-act]');
    if (!el || el.tagName === 'INPUT' || el.disabled) return;
    actions[el.dataset.act]?.(el);
});
document.addEventListener('change', event => {
    const el = event.target.closest('input[type=checkbox][data-act]');
    if (el) actions[el.dataset.act]?.(el);
});
const rerenderInput = (id, assign) => event => {
    if (event.target.id !== id) return false;
    assign(event.target.value);
    const position = event.target.selectionStart;
    render(true);
    const input = $(`#${id}`);
    if (input) { input.focus(); input.setSelectionRange(position, position); }
    return true;
};
const inputHandlers = [
    rerenderInput('search', v => { ui.search = v; }),
    rerenderInput('drops-search', v => { ui.dropsSearch = v; }),
    rerenderInput('inv-search', v => { ui.invSearch = v; })
];
document.addEventListener('input', event => {
    if (event.target.id === 'game-input') { ui.suggestIndex = 0; renderSuggestions(); return; }
    for (const handler of inputHandlers) if (handler(event)) return;
});
document.addEventListener('keydown', event => {
    if (preview) {
        if (event.key === 'Escape') closePreview();
        else if (event.key === 'ArrowRight') stepPreview(t.dir === 'rtl' ? -1 : 1);
        else if (event.key === 'ArrowLeft') stepPreview(t.dir === 'rtl' ? 1 : -1);
        else return;
        event.preventDefault();
        return;
    }
    if ((event.key === 'Enter' || event.key === ' ') && event.target.matches?.('[data-pv]')) {
        event.preventDefault();
        openPreview(event.target);
        return;
    }
    if (event.key === 'Escape') {
        if (ui.drawerKey) { closeDrawer(); return; }
        const box = $('#game-suggest');
        if (box) box.hidden = true;
        return;
    }
    if (event.target.id === 'game-input') {
        const count = ui.suggest?.length || 0;
        if (event.key === 'ArrowDown') { ui.suggestIndex = Math.min(count - 1, (ui.suggestIndex || 0) + 1); renderSuggestions(); event.preventDefault(); }
        else if (event.key === 'ArrowUp') { ui.suggestIndex = Math.max(0, (ui.suggestIndex || 0) - 1); renderSuggestions(); event.preventDefault(); }
        else if (event.key === 'Enter') pickGame(ui.suggest?.[ui.suggestIndex || 0]);
        return;
    }
    if ((event.key === 'Enter' || event.key === ' ') && event.target.classList?.contains('tile')) {
        event.preventDefault();
        openDrawer(event.target.dataset.key);
    }
});
document.addEventListener('focusin', event => { if (event.target.id === 'game-input') renderSuggestions(); });
document.addEventListener('mousedown', event => {
    if (!event.target.closest('.add-box')) { const box = $('#game-suggest'); if (box) box.hidden = true; }
});
// Broken pictures become placeholders (inline handlers are blocked by the page's security policy).
document.addEventListener('error', event => {
    const el = event.target;
    if (el.tagName !== 'IMG') return;
    if (el.getAttribute('src')) brokenImages.add(el.getAttribute('src'));
    const fb = el.dataset.fb;
    if (fb === 'initial') { el.replaceWith(document.createTextNode(el.parentElement?.dataset.initial || '?')); return; }
    const ph = document.createElement('span');
    ph.className = `ph ${el.className}`;
    ph.innerHTML = icon(fb || 'gift');
    el.replaceWith(ph);
}, true);
$('#login-cancel').addEventListener('click', () => api.cancelLogin());

// ---- language --------------------------------------------------------------------------
/** Switches every word on screen to the chosen language. Arabic also flips the layout to right-to-left. */
function applyLanguage(code, first = false) {
    t = window.I18N.make(code);
    document.documentElement.lang = t.lang;
    document.documentElement.dir = t.dir;
    for (const el of $$('[data-i18n]')) el.textContent = t(el.dataset.i18n);
    for (const el of $$('.nav')) el.title = t(el.querySelector('[data-i18n]')?.dataset.i18n || '');
    lastHtml = '';
    lastDrawerHtml = '';
    renderedPage = null;
    if (state) render(true);
    if (!first && state) toast(t('Language changed.'));
}

// ---- wiring ----------------------------------------------------------------------------
for (const el of $$('[data-icon]')) el.outerHTML = icon(el.dataset.icon);

function handleClaims(next) {
    const newest = next.claims[0]?.at || 0;
    if (lastClaimSeen === null) { lastClaimSeen = newest; return; }
    if (newest > lastClaimSeen) {
        freshSince = lastClaimSeen;
        for (const c of next.claims.filter(c => c.at > lastClaimSeen).slice(0, 3)) celebrate(c);
        lastClaimSeen = newest;
    }
}

/** Last line of defence: drop or fix anything malformed before the pages see it. */
function cleanState(next) {
    const list = value => (Array.isArray(value) ? value.filter(Boolean) : []);
    next.accounts = list(next.accounts);
    next.games = list(next.games).filter(g => g.key && g.name != null);
    next.settings = next.settings && typeof next.settings === 'object' ? next.settings : {};
    next.claims = list(next.claims);
    next.queue = list(next.queue).filter(q => q.platform && q.campaignId != null);
    next.inventory = list(next.inventory).map(s => ({ ...s, items: list(s.items) }));
    next.platforms = next.platforms || {};
    next.miners = list(next.miners).map(m => ({ ...m, rewards: list(m.rewards), claimIssues: list(m.claimIssues), ready: list(m.ready) }));
    next.catalog = list(next.catalog).filter(c => c.game && c.game.name != null).map(c => ({
        ...c,
        name: String(c.name ?? ''),
        game: { ...c.game, name: String(c.game.name) },
        channels: list(c.channels).filter(ch => ch.login),
        rewards: list(c.rewards).map(r => ({ ...r, name: String(r.name ?? '') })),
        accounts: list(c.accounts)
    }));
    return next;
}

api.onState(next => {
    if (!next || typeof next !== 'object') return;
    next = cleanState(next);
    safely(() => handleClaims(next));
    state = next;
    if ((next.settings?.language || 'en') !== t.lang) applyLanguage(next.settings.language);
    else render();
});
api.onNavigate(next => go(next));
api.onLoginStep(step => {
    const platform = $('#login-modal').dataset.platform || 'twitch';
    if (step.text) $('#login-text').textContent = t(step.text);
    if (step.step === 'activate') setSteps(platform, 1);
    if (step.code) { const code = $('#login-code'); code.textContent = step.code; code.hidden = false; }
});
api.onLog(entry => {
    logs.push(entry);
    if (logs.length > 800) logs.shift();
    if (page !== 'logs') return;
    const box = $('#logbox');
    const show = ui.logLevel === 'all' || entry.level === ui.logLevel || (ui.logLevel === 'warn' && entry.level === 'error');
    if (box && show) {
        const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
        box.insertAdjacentHTML('beforeend', logLine(entry));
        if (stick) box.scrollTop = box.scrollHeight;
        lastHtml = '';
    }
});

(async () => {
    // The background may still be starting: keep asking until it answers.
    for (let attempt = 0; ; attempt++) {
        try {
            const first = cleanState(await api.state());
            handleClaims(first);
            state = first;
            logs = await api.logs().catch(() => []);
            applyLanguage(first.settings?.language || 'en', true);
            return;
        } catch (error) {
            if (attempt === 3) report(`Startup: ${error.stack || error}`);
            await new Promise(r => setTimeout(r, Math.min(5000, 500 * (attempt + 1))));
        }
    }
})();
