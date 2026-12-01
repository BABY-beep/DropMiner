// Free stuff: games that are free to keep for a short time, plus skins, in-game items, DLC and betas.
// DropMiner only lists them and opens the official page; the user claims them with their own login.
// Sources: GamerPower's giveaway list (free API, credit link required) and Epic's own free-games feed.
// Game quality comes from Steam's public review summary. Everything is cached and fetched gently.
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const GAMERPOWER_URL = 'https://www.gamerpower.com/api/giveaways';
const EPIC_URL = 'https://store-site-backend-static.ak.epicgames.com/freeGamesPromotions?locale=en-US';
const REFRESH_MS = 30 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;
const LINK_TTL = 7 * 24 * 3600 * 1000;
const RATING_TTL = 3 * 24 * 3600 * 1000;
const NOTIFY_CAP = 5; // never more than this many popups from one refresh
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 DropMiner';

// ---- small helpers -------------------------------------------------------------------
const norm = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function hostOf(url) {
    try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}
const onHost = (host, list) => list.some(d => host === d || host.endsWith('.' + d));

/** GamerPower dates are UTC "YYYY-MM-DD HH:MM:SS", or "N/A". */
function parseWhen(value) {
    if (!value || /n\/a/i.test(value)) return null;
    const time = Date.parse(String(value).trim().replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? '' : 'Z'));
    return Number.isFinite(time) ? time : null;
}
/** "$19.99" -> 19.99; "N/A" -> null. */
function parseWorth(value) {
    const m = /\$\s*([\d,]+(?:\.\d+)?)/.exec(String(value || ''));
    return m ? Number(m[1].replace(/,/g, '')) : null;
}
/** Plain text from GamerPower's HTML-ish instructions, a few short lines. */
function plainText(value, maxLines = 6) {
    return String(value || '')
        .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|li|div)>/gi, '\n').replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, maxLines).map(s => s.slice(0, 220)).join('\n');
}

// Every big PC launcher, i.e. where a free game or item ends up. hosts = its own store and claim pages,
// group = its switch in Settings, scheme = the link Windows starts it with (to see what's installed).
const LAUNCHERS = {
    steam: { name: 'Steam', hosts: ['steampowered.com', 'steamcommunity.com'], group: 'freeSteam', schemes: ['steam'] },
    epic: { name: 'Epic Games', hosts: ['epicgames.com', 'fortnite.com'], group: 'freeEpic', schemes: ['com.epicgames.launcher'] },
    gog: { name: 'GOG Galaxy', hosts: ['gog.com'], group: 'freeGog', schemes: ['goggalaxy'] },
    ubisoft: { name: 'Ubisoft Connect', hosts: ['ubisoft.com', 'ubi.com'], group: 'freeUbisoft', schemes: ['uplay'] },
    ea: { name: 'EA app', hosts: ['ea.com', 'origin.com'], group: 'freeEa', schemes: ['link2ea', 'origin2', 'origin'] },
    battlenet: { name: 'Battle.net', hosts: ['battle.net', 'blizzard.com'], group: 'freeBattlenet', schemes: ['battlenet'] },
    riot: { name: 'Riot Client', hosts: ['riotgames.com', 'leagueoflegends.com', 'playvalorant.com'], group: 'freeRiot', schemes: ['riotclient'] },
    xbox: { name: 'Xbox app', hosts: ['xbox.com', 'microsoft.com'], group: 'freeXbox', schemes: ['ms-windows-store'] },
    amazon: { name: 'Amazon Games', hosts: ['gaming.amazon.com', 'luna.amazon.com'], group: 'freePrime', schemes: ['amazon-games'] },
    itch: { name: 'itch.io', hosts: ['itch.io'], group: 'freeItch', schemes: ['itchio'] },
    rockstar: { name: 'Rockstar Games', hosts: ['rockstargames.com'], group: 'freeRockstar', schemes: ['rockstar'] }
};
// GamerPower's platform names.
const PLATFORM_WORDS = [
    [/^steam$/, 'steam'], [/^epic( games)?( store)?$/, 'epic'], [/^gog(\.com)?( galaxy)?$/, 'gog'], [/^(ubisoft|ubisoft connect|uplay)$/, 'ubisoft'],
    [/^itch\.?io$/, 'itch'], [/^(battle\.net|blizzard)$/, 'battlenet'], [/^(origin|ea app|ea)$/, 'ea'], [/^riot( games| client)?$/, 'riot'],
    [/^rockstar( games)?( launcher)?$/, 'rockstar'], [/^(microsoft store|windows( store)?|xbox app|pc game pass)$/, 'xboxpc'], [/^drm-?free$/, 'drmfree'],
    [/^playstation ?[345]?$|^ps[345]$/, 'ps'], [/^xbox/, 'xbox'], [/^(nintendo )?switch( ?2)?$/, 'switch'],
    [/^android$/, 'android'], [/^ios$/, 'ios'], [/^vr$/, 'vr'], [/^pc$/, 'pc'], [/^(prime gaming|amazon( games)?)$/, 'prime']
];
const PLATFORM_LAUNCHER = { steam: 'steam', epic: 'epic', gog: 'gog', ubisoft: 'ubisoft', ea: 'ea', battlenet: 'battlenet', riot: 'riot', xboxpc: 'xbox', prime: 'amazon', itch: 'itch', rockstar: 'rockstar' };
const CONSOLE = ['ps', 'xbox', 'switch'], MOBILE = ['android', 'ios'];
// Skins and items rarely say where they go; the game usually does.
const GAME_LAUNCHERS = [
    [/\b(overwatch|diablo|world of warcraft|hearthstone|starcraft|heroes of the storm|warcraft)\b/i, 'battlenet'],
    [/\b(valorant|league of legends|teamfight tactics|legends of runeterra|2xko)\b/i, 'riot'],
    [/\b(apex legends|battlefield|ea sports fc|fifa|the sims|need for speed|madden)\b/i, 'ea'],
    [/\b(rainbow six|assassin'?s creed|the division|far cry|for honor|the crew|ghost recon|skull and bones)\b/i, 'ubisoft'],
    [/\b(fortnite|rocket league|fall guys)\b/i, 'epic'],
    [/\b(grand theft auto|gta|red dead)\b/i, 'rockstar'],
    [/\b(counter-strike|cs2|dota 2|team fortress|deadlock)\b/i, 'steam']
];
function parsePlatforms(value) {
    const out = new Set();
    for (const raw of String(value || '').split(',')) {
        const word = raw.trim().toLowerCase();
        if (!word) continue;
        const hit = PLATFORM_WORDS.find(([re]) => re.test(word));
        out.add(hit ? hit[1] : 'other');
    }
    // "PC" next to a real store says nothing more; keep it only when it's the only PC entry.
    if (out.size > 1 && out.has('pc') && [...out].some(p => !['pc', 'ps', 'xbox', 'switch', 'android', 'ios', 'vr'].includes(p))) out.delete('pc');
    return [...out];
}

// Official stores, platforms and big, well-known partners ("Official stores only" keeps just these).
const OFFICIAL = [
    'steampowered.com', 'steamcommunity.com', 'epicgames.com', 'gog.com', 'ubisoft.com', 'ubi.com', 'ea.com', 'battle.net', 'blizzard.com',
    'gaming.amazon.com', 'luna.amazon.com', 'xbox.com', 'microsoft.com', 'playstation.com', 'nintendo.com', 'itch.io',
    'humblebundle.com', 'fanatical.com', 'indiegala.com', 'alienwarearena.com', 'steelseries.com', 'razer.com',
    'twitch.tv', 'kick.com', 'discord.com', 'riotgames.com', 'leagueoflegends.com', 'playvalorant.com', 'rockstargames.com',
    'bethesda.net', '2k.com', 'wargaming.net', 'worldoftanks.com', 'worldofwarships.com', 'warframe.com', 'ign.com', 'gamerpower.com'
];
// Publishers' own sites (a game's own site counts too: "Free Rocket League Codes" on rocketleague.com).
const PUBLISHERS = [
    'bungie.net', 'overkillsoftware.com', 'paradoxinteractive.com', 'paradoxplaza.com', 'minecraft.net', 'mojang.com', 'wizards.com',
    'square-enix.com', 'bandainamcoent.com', 'sega.com', 'capcom.com', 'konami.com', 'cdprojektred.com', 'cdprojekt.com',
    'focus-entmt.com', 'thqnordic.com', 'devolverdigital.com', 'krafton.com', 'pubg.com', 'nexon.com', 'ncsoft.com', 'smilegate.com',
    'hoyoverse.com', 'mihoyo.com', 'gaijin.net', 'warthunder.com', 'wildcard.com', 'zenimax.com', 'elderscrollsonline.com', 'take2games.com',
    'activision.com', 'callofduty.com', 'tencentgames.com', 'levelinfinite.com', 'netease.com', 'pearlabyss.com', 'grindinggear.com', 'pathofexile.com'
];
const siteLabel = host => (host.split('.').length >= 2 ? host.split('.').slice(-2)[0] : host);
/** A store, a big partner, the publisher, or the game's own site. Never GamerPower's own pages. */
function isOfficial(url, title) {
    const host = hostOf(url || '');
    if (!host || host === 'gamerpower.com') return false;
    if (onHost(host, OFFICIAL) || onHost(host, PUBLISHERS)) return true;
    const label = norm(siteLabel(host));
    return label.length >= 5 && norm(title).includes(label);
}
// A free game claimed right on a launcher's own store page is a "free game". One handed out as a key by a
// partner site (Alienware Arena, Fanatical, IndieGala…) is a "game key", only shown when that's switched on.
const STORES = [...Object.values(LAUNCHERS).flatMap(l => l.hosts), 'playstation.com', 'nintendo.com'];
function claimedInStore(raw) {
    if (raw.source === 'epic') return true;
    if (raw.url) return onHost(hostOf(raw.url), STORES);
    // Not followed yet: GamerPower names partner-site keys "... (Alienware Arena) Key Giveaway".
    return !raw.keyDrop && !raw.viaPartner;
}
/** Which launcher it ends up in (games: the store you claim on; skins: the game's launcher). */
function launcherOf(item) {
    if (item.source === 'epic') return 'epic';
    const host = hostOf(item.url || '');
    const byHost = host && host !== 'gamerpower.com' ? Object.keys(LAUNCHERS).find(id => onHost(host, LAUNCHERS[id].hosts)) || null : null;
    const byPlatform = (item.platforms || []).map(p => PLATFORM_LAUNCHER[p]).find(Boolean) || null;
    const byTitle = GAME_LAUNCHERS.find(([re]) => re.test(item.title || ''))?.[1] || null;
    return item.kind === 'game' ? byHost || byPlatform || byTitle : byTitle || byPlatform || byHost;
}
// Never sent anywhere near these: raffle and "do tasks" tools, link shorteners, file hosts.
const BLOCKED = [
    'gleam.io', 'woobox.com', 'rafflecopter.com', 'kingsumo.com', 'viralsweep.com', 'bit.ly', 'tinyurl.com', 'linkvertise.com',
    'adf.ly', 'shorte.st', 'ouo.io', 'exe.io', 'cutt.ly', 'mediafire.com', 'mega.nz', 'grabfreegames.com'
];
const RAFFLE = /\b(chance to win|enter (?:to win|for (?:a|the) chance)|sweepstakes?|raffle|lucky draw|prize draw|winners? (?:will be|are) (?:chosen|selected|drawn|picked|announced))\b/i;
const SURVEY = /\b(surveys?|offer ?walls?|complete (?:the )?offers?)\b/i;
const PAYMENT = /\b(credit card|debit card|payment (?:method|details|information)|billing (?:info|information|details))\b/i;
const WEEKEND = /\b(free weekend|free to play (?:this|until|for a limited)|play (?:it )?for free (?:until|this weekend|for \d+ days)|free trial)\b/i;
const KEEP = /\b(keep|forever|yours to keep|permanently|add (?:it )?to your library)\b/i;

/** Title without "(Steam) Giveaway"-style noise, for showing and for matching. */
function cleanTitle(title) {
    return String(title || '')
        .replace(/\s*\((?:steam|epic games(?: store)?|gog(?:\.com)?|itch\.?io|ubisoft(?: connect)?|indiegala|stove|onstove|prime gaming|alienware arena|ign|fanatical|humble(?: bundle)?|steelseries|xbox[^)]*|playstation[^)]*|ps[45]|android|ios|pc|battle\.net|ea app|origin|giveaway)\)\s*/gi, ' ')
        .replace(/\s+(?:steam\s+)?(?:key\s+)?giveaway\s*$/i, '')
        .replace(/\s+/g, ' ').trim();
}
/** Just the game's name, for looking it up on Steam. */
function gameName(title) {
    return cleanTitle(title).replace(/\s*[-:|–]\s*(free|dlc|key|pack|bundle|skin|loot|beta|early access)\b.*$/i, '').replace(/\b(free|key|giveaway)\b/gi, '').replace(/\s+/g, ' ').trim();
}

/** The Steam search hit for a game: the same name, or the same name with a subtitle ("Dead Age 2: The Zombie Survival RPG"). */
const plainName = s => norm(String(s || '').replace(/&/g, ' and ').replace(/[™®©]/g, ''));
const nameHead = s => String(s || '').split(/\s*:\s*|\s+[-–—]\s+/)[0];
function steamMatch(items, name) {
    const apps = (Array.isArray(items) ? items : []).filter(x => x && x.id && (!x.type || x.type === 'app'));
    const key = plainName(name);
    if (!key) return null;
    return apps.find(x => plainName(x.name) === key)
        || apps.find(x => plainName(nameHead(x.name)) === key)
        || null;
}
/** Steam's words for a review score, for sources that only give the numbers. */
function steamVerdict(pct, total) {
    if (total < 10) return '';
    if (pct >= 80) return pct >= 95 && total >= 500 ? 'Overwhelmingly Positive' : total >= 50 ? 'Very Positive' : 'Positive';
    if (pct >= 70) return 'Mostly Positive';
    if (pct >= 40) return 'Mixed';
    if (pct >= 20) return 'Mostly Negative';
    return total >= 500 ? 'Overwhelmingly Negative' : total >= 50 ? 'Very Negative' : 'Negative';
}

const PARTNER_TITLE = /\((?:alienware arena|indiegala|fanatical|ign|humble[^)]*|steelseries|gamesradar|prime gaming|gx\.games|[^)]*arena)\)/i;

// ---- normalizing the two sources ----------------------------------------------------------
function kindOf(type) {
    const t = String(type || '').toLowerCase();
    if (t === 'game') return { kind: 'game', sub: null };
    if (t.includes('dlc')) return { kind: 'loot', sub: 'dlc' };
    if (t.includes('early') || t.includes('beta') || t.includes('playtest')) return { kind: 'beta', sub: 'beta' };
    return { kind: 'loot', sub: 'item' };
}

function fromGamerPower(raw) {
    if (!raw || typeof raw !== 'object' || raw.id == null || !raw.title) return null;
    if (String(raw.status || 'Active').toLowerCase() !== 'active') return null;
    const { kind, sub } = kindOf(raw.type);
    const text = `${raw.title} ${raw.description || ''} ${raw.instructions || ''}`;
    const platforms = parsePlatforms(raw.platforms);
    return {
        id: `gp:${raw.id}`,
        source: 'gamerpower',
        kind, sub,
        title: cleanTitle(raw.title) || String(raw.title),
        game: kind === 'game' ? cleanTitle(raw.title) : null,
        image: /^https:\/\//.test(raw.image || '') ? raw.image : (/^https:\/\//.test(raw.thumbnail || '') ? raw.thumbnail : null),
        worth: parseWorth(raw.worth),
        endsAt: parseWhen(raw.end_date),
        publishedAt: parseWhen(raw.published_date),
        platforms,
        prime: /prime gaming/i.test(`${raw.title} ${raw.platforms}`) || platforms.includes('prime'),
        users: Number(raw.users) || 0,
        instructions: plainText(raw.instructions),
        description: plainText(raw.description, 3),
        openUrl: /^https:\/\/(www\.)?gamerpower\.com\//.test(raw.open_giveaway_url || '') ? raw.open_giveaway_url : (/^https:\/\//.test(raw.open_giveaway_url || '') ? raw.open_giveaway_url : null),
        keyDrop: /\bkeys?\b/i.test(raw.title),
        viaPartner: PARTNER_TITLE.test(raw.title),
        raffle: RAFFLE.test(text),
        survey: SURVEY.test(text),
        payment: PAYMENT.test(text) && !/prime/i.test(text),
        weekend: kind === 'game' && WEEKEND.test(text) && !KEEP.test(text)
    };
}

function epicSlug(e) {
    const map = list => (Array.isArray(list) ? list : []).find(m => m && m.pageSlug && (!m.pageType || m.pageType === 'productHome'))?.pageSlug;
    return map(e.offerMappings) || map(e.catalogNs?.mappings) || (e.productSlug ? String(e.productSlug).replace(/\/home$/, '') : null) || null;
}
function epicImage(e) {
    const images = Array.isArray(e.keyImages) ? e.keyImages : [];
    for (const type of ['OfferImageWide', 'DieselStoreFrontWide', 'featuredMedia', 'Thumbnail', 'OfferImageTall']) {
        const hit = images.find(i => i.type === type && /^https:\/\//.test(i.url || ''));
        if (hit) return hit.url;
    }
    return null;
}
/** Epic's own list: games free right now, and next week's. */
function fromEpic(json, now = Date.now()) {
    const elements = json?.data?.Catalog?.searchStore?.elements;
    const current = [], upcoming = [];
    if (!Array.isArray(elements)) return { current, upcoming };
    for (const e of elements) {
        if (!e || !e.title) continue;
        const slug = epicSlug(e);
        const offers = (e.promotions?.promotionalOffers || []).flatMap(p => p?.promotionalOffers || []);
        const later = (e.promotions?.upcomingPromotionalOffers || []).flatMap(p => p?.promotionalOffers || []);
        const isFree = o => o?.discountSetting?.discountPercentage === 0;
        const price = e.price?.totalPrice || {};
        const decimals = price.currencyInfo?.decimals ?? 2;
        const worth = Number.isFinite(price.originalPrice) && price.originalPrice > 0 ? price.originalPrice / 10 ** decimals : null;
        const base = {
            source: 'epic', kind: 'game', sub: null,
            title: String(e.title), game: String(e.title), image: epicImage(e), worth,
            platforms: ['epic'], prime: false, users: 0, instructions: '', description: plainText(e.description, 2),
            url: slug ? `https://store.epicgames.com/p/${slug}` : null, epicSlug: slug,
            raffle: false, survey: false, payment: false, weekend: false, mystery: /mystery game/i.test(e.title)
        };
        const live = offers.find(o => isFree(o) && Date.parse(o.startDate) <= now && Date.parse(o.endDate) > now);
        if (live && (price.discountPrice === 0 || price.discountPrice == null)) {
            current.push({ ...base, id: `epic:${slug || norm(e.title)}`, endsAt: Date.parse(live.endDate), startsAt: Date.parse(live.startDate) });
        }
        const next = later.find(o => isFree(o) && Date.parse(o.endDate) > now);
        if (next && !live) upcoming.push({ ...base, id: `epic-next:${slug || norm(e.title)}`, startsAt: Date.parse(next.startDate), endsAt: Date.parse(next.endDate) });
    }
    upcoming.sort((a, b) => a.startsAt - b.startsAt);
    return { current, upcoming };
}

/** One list: Epic's own entries replace GamerPower's copy of the same Epic game (better dates and link). */
function merge(gamerpower, epic) {
    const epicTitles = new Set(epic.map(e => norm(e.title)));
    const out = epic.map(e => {
        const twin = gamerpower.find(g => g.kind === 'game' && g.platforms.includes('epic') && norm(g.title) === norm(e.title));
        return twin ? { ...e, users: twin.users, instructions: twin.instructions || e.instructions, image: e.image || twin.image } : e;
    });
    for (const g of gamerpower) {
        if (g.kind === 'game' && g.platforms.includes('epic') && epicTitles.has(norm(g.title))) continue;
        out.push(g);
    }
    return out;
}

// ---- where a giveaway really goes -----------------------------------------------------------
const isGamerPower = url => /^https?:\/\/(www\.)?gamerpower\.com\//i.test(url);
/** Finds the forward target on GamerPower's "opening the giveaway" page (meta refresh, script or button). */
function forwardTarget(html) {
    const text = String(html || '').slice(0, 400000);
    const patterns = [
        /<meta[^>]+http-equiv=["']?refresh["']?[^>]*content=["'][^"']*?url=['"]?([^"'>\s]+)/i,
        /(?:window\.|document\.)?location(?:\.href)?\s*=\s*["'](https?:\/\/[^"']+)["']/i,
        /location\.(?:replace|assign)\(\s*["'](https?:\/\/[^"']+)["']\s*\)/i
    ];
    for (const re of patterns) {
        const m = re.exec(text);
        if (m && !isGamerPower(m[1])) return m[1].replace(/&amp;/g, '&');
    }
    // Last resort: the first link on the page that goes to a known store.
    for (const m of text.matchAll(/href=["'](https:\/\/[^"'#\s]+)["']/gi)) {
        const host = hostOf(m[1]);
        if (host && !isGamerPower(m[1]) && onHost(host, OFFICIAL)) return m[1].replace(/&amp;/g, '&');
    }
    return null;
}
/** Steam app id or Epic page from a store link (for the launcher and the rating). */
function storeIds(url) {
    const steam = /store\.steampowered\.com\/app\/(\d+)/i.exec(url || '');
    const epic = /store\.epicgames\.com\/(?:[a-z]{2}(?:-[A-Z]{2})?\/)?(?:p|product)\/([a-z0-9-]+)/i.exec(url || '');
    const ms = /(?:xbox|microsoft)\.com\/.*?\/([0-9a-z]{12})(?:[/?#]|$)/i.exec(url || '');
    return { steamAppId: steam ? Number(steam[1]) : null, epicSlug: epic ? epic[1].toLowerCase() : null, msProductId: ms ? ms[1].toUpperCase() : null };
}

// ---- deciding what to show ----------------------------------------------------------------
// The launcher switches in Settings go by where it ends up: a Steam key from Alienware Arena is a Steam
// game (shown with the Game keys switch on), Overwatch skins go to Battle.net, Valorant skins to Riot.
/** Why an item is not shown, or null when it is. Order matters: the first reason wins. */
function hideReason(item, settings) {
    if (item.raffle) return 'raffle';
    if (item.survey || item.payment) return 'unsafe';
    const host = hostOf(item.url || '');
    if (item.url && (!/^https:\/\//i.test(item.url) || onHost(host, BLOCKED))) return 'unsafe';
    if (settings.freeOfficialOnly && !isOfficial(item.url, item.title)) return 'unofficial';
    if (item.prime && !settings.freePrime) return 'prime';
    if (item.weekend && !settings.freeWeekends) return 'weekend';
    const tokens = item.platforms.length ? item.platforms : ['pc'];
    if (!tokens.some(p => !CONSOLE.includes(p) && !MOBILE.includes(p))) {
        // Only for consoles or phones: those switches decide.
        return tokens.some(p => settings[MOBILE.includes(p) ? 'freeMobile' : 'freeConsoles'] !== false) ? null : 'platform';
    }
    const launcher = launcherOf(item);
    const group = launcher ? LAUNCHERS[launcher].group : 'freeOtherPc';
    if (group === 'freePrime') return null; // Prime Gaming has its own switch, checked above
    return settings[group] === false ? 'platform' : null;
}

/** Quality of a free game. Off: everything. Good: 70%+ with 200+ reviews. Great: 85%+ with 1000+. */
function judgeQuality(item, level) {
    if (item.kind !== 'game' || level === 'off') return { ok: true };
    const r = item.rating;
    const need = level === 'great' ? { pct: 85, total: 1000, worth: 15 } : { pct: 70, total: 200, worth: 5 };
    if (r && r.total >= 50) {
        if (r.pct < need.pct) return { ok: false, why: 'rating' };
        if (r.total < need.total) return { ok: false, why: 'few' };
        return { ok: true };
    }
    // No (useful) Steam rating: a real price is the next best sign it's a proper game.
    if (item.worth != null && item.worth >= need.worth) return { ok: true, unrated: true };
    return { ok: false, why: r ? 'few' : 'cheap' };
}

function isMine(item, games) {
    const text = ` ${String(item.title || '').toLowerCase()} `;
    return games.some(g => {
        const name = String(g.name || '').toLowerCase().trim();
        if (name.length < 3) return false;
        const re = new RegExp(`(^|[^a-z0-9])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i');
        return re.test(text);
    });
}

const TIER = { great: 3, good: 2, unrated: 1, low: 0 };
function tierOf(item) {
    const r = item.rating;
    if (r && r.total >= 1000 && r.pct >= 85) return 'great';
    if (r && r.total >= 200 && r.pct >= 70) return 'good';
    if (!r || r.total < 50) return 'unrated';
    return 'low';
}

// ---- the engine ------------------------------------------------------------------------------
class Freebies {
    constructor({ store, log, notifier, onChange, cacheFile, fetchImpl }) {
        this.store = store;
        this.log = log;
        this.notifier = notifier;
        this.onChange = onChange;
        this.fetch = fetchImpl || ((...args) => fetch(...args));
        this.cacheFile = cacheFile || path.join(app.getPath('userData'), 'freebies-cache.json');
        this.items = [];
        this.upcoming = [];
        this.links = {};    // giveaway id -> { url, at }
        this.ratings = {};  // game name key -> { appId, rating, at }
        this.fetchedAt = 0;
        this.error = null;
        this.timer = null;
        try {
            const saved = JSON.parse(fs.readFileSync(this.cacheFile, 'utf-8'));
            this.items = Array.isArray(saved.items) ? saved.items : [];
            this.upcoming = Array.isArray(saved.upcoming) ? saved.upcoming : [];
            this.links = saved.links && typeof saved.links === 'object' ? saved.links : {};
            this.ratings = saved.ratings && typeof saved.ratings === 'object' ? saved.ratings : {};
            this.fetchedAt = Number(saved.fetchedAt) || 0;
        } catch {
            // first start
        }
    }

    get state() {
        const s = this.store.data;
        if (!s.freebies || typeof s.freebies !== 'object') s.freebies = { claimed: {}, hidden: {}, opened: {}, seen: {}, seeded: false };
        for (const k of ['claimed', 'hidden', 'opened', 'seen']) if (!s.freebies[k] || typeof s.freebies[k] !== 'object') s.freebies[k] = {};
        return s.freebies;
    }

    start() {
        if (this.timer) return;
        this.timer = setInterval(() => this.tick(), 60 * 1000);
        this.nextAt = this.fetchedAt + REFRESH_MS;
        this.tick();
    }

    stop() {
        clearInterval(this.timer);
        this.timer = null;
    }

    tick() {
        if (Date.now() >= (this.nextAt || 0)) this.refresh().catch(error => this.log.warn(`Free games check failed: ${error.message}`));
    }

    async getJson(url, timeout = 20000) {
        const response = await this.fetch(url, { headers: { Accept: 'application/json', 'User-Agent': UA }, signal: AbortSignal.timeout(timeout) });
        if (response.status === 201) return [];
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
    }

    async refresh({ force = false } = {}) {
        if (this.busy) return;
        if (!force && Date.now() < (this.nextAt || 0)) return;
        this.busy = true;
        try {
            const [gp, epic] = await Promise.allSettled([this.getJson(GAMERPOWER_URL), this.getJson(EPIC_URL)]);
            const now = Date.now();
            const gpItems = gp.status === 'fulfilled' && Array.isArray(gp.value) ? gp.value.map(fromGamerPower).filter(Boolean) : null;
            const epicLists = epic.status === 'fulfilled' ? fromEpic(epic.value, now) : null;
            if (!gpItems && !epicLists) {
                this.error = 'offline';
                this.nextAt = now + RETRY_MS;
                this.log.warn(`Could not load free games (${gp.reason?.message || 'no answer'}); trying again in 10 minutes.`);
                this.onChange?.();
                return;
            }
            const keepEpic = this.items.filter(i => i.source === 'epic');
            const keepGp = this.items.filter(i => i.source === 'gamerpower');
            // An empty answer from one source is a hiccup: keep what we had from it.
            const gpNow = gpItems && (gpItems.length || !keepGp.length) ? gpItems : keepGp;
            const epicNow = epicLists ? epicLists.current : keepEpic;
            this.items = merge(gpNow, epicNow).filter(i => !i.endsAt || i.endsAt > now);
            if (epicLists) this.upcoming = epicLists.upcoming;
            this.error = gpItems ? null : 'partial';
            this.fetchedAt = now;
            this.nextAt = now + REFRESH_MS;
            this.applyLinks();
            const counts = this.items.reduce((c, i) => (c[i.kind] = (c[i.kind] || 0) + 1, c), {});
            this.log.info(`Free stuff: ${counts.game || 0} free games, ${(counts.loot || 0) + (counts.beta || 0)} giveaways.`);
            this.save();
            this.onChange?.();
            await this.resolveLinks();
            await this.rateGames();
            // Links still to follow: come back in a few minutes instead of half an hour.
            if (this.items.some(i => !i.url && i.openUrl && !this.links[i.id])) this.nextAt = Date.now() + 3 * 60 * 1000;
            this.notifyNew();
            this.save();
            this.onChange?.();
        } finally {
            this.busy = false;
        }
    }

    applyLinks() {
        for (const item of this.items) {
            const link = this.links[item.id];
            if (!item.url && link?.url) item.url = link.url;
            Object.assign(item, Object.fromEntries(Object.entries(storeIds(item.url)).filter(([, v]) => v != null)));
            const rating = this.ratings[norm(gameName(item.game || item.title))];
            if (item.kind === 'game' && rating?.rating) item.rating = rating.rating;
            // Only for games claimed in the store: a key's button must go to the site that hands out the key.
            if (item.kind === 'game' && rating?.appId && !item.steamAppId && item.platforms.includes('steam') && claimedInStore(item)) item.steamAppId = rating.appId;
        }
    }

    /** Follows GamerPower's tracked links to the real claim pages (once per giveaway, kept for a week). */
    async resolveLinks(limit = 100) {
        const now = Date.now();
        const todo = this.items.filter(i => !i.url && i.openUrl && (!this.links[i.id] || now - this.links[i.id].at > LINK_TTL))
            .sort((a, b) => (a.kind === 'game' ? 0 : 1) - (b.kind === 'game' ? 0 : 1) || b.users - a.users)
            .slice(0, limit);
        let found = 0;
        for (const item of todo) {
            const url = await this.followLink(item.openUrl).catch(() => null);
            this.links[item.id] = { url, at: Date.now() };
            if (url) { item.url = url; Object.assign(item, Object.fromEntries(Object.entries(storeIds(url)).filter(([, v]) => v != null))); found++; }
            await sleep(700);
        }
        if (todo.length) this.log.debug(`Free stuff: found the real page for ${found} of ${todo.length} giveaways.`);
        // Forget links of giveaways that are gone.
        const ids = new Set(this.items.map(i => i.id));
        for (const id of Object.keys(this.links)) if (!ids.has(id) && now - this.links[id].at > LINK_TTL) delete this.links[id];
    }

    async followLink(start) {
        let url = start;
        for (let hop = 0; hop < 6; hop++) {
            const response = await this.fetch(url, { redirect: 'manual', headers: { 'User-Agent': UA, Accept: 'text/html,*/*' }, signal: AbortSignal.timeout(15000) });
            if (response.status >= 300 && response.status < 400) {
                const location = response.headers.get('location');
                if (!location) return null;
                url = new URL(location, url).href;
                if (!isGamerPower(url)) return /^https:\/\//i.test(url) ? url : null;
                continue;
            }
            if (!response.ok || !isGamerPower(url)) return null;
            const next = forwardTarget(await response.text());
            if (!next) return null;
            url = new URL(next, url).href;
            if (!isGamerPower(url)) return /^https:\/\//i.test(url) ? url : null;
        }
        return null;
    }

    /** JSON from Steam. Steam sometimes answers with its home page instead (a redirect): that's an error here. */
    async steamJson(url, timeout = 15000) {
        const response = await this.fetch(url, {
            redirect: 'manual',
            headers: { Accept: 'application/json', 'Accept-Language': 'en-US,en;q=0.9', 'User-Agent': UA },
            signal: AbortSignal.timeout(timeout)
        });
        if (response.status >= 300 && response.status < 400) throw new Error(`sent to ${hostOf(new URL(response.headers.get('location') || '/', url).href) || 'another page'} (HTTP ${response.status})`);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const text = await response.text();
        if (!/^\s*[[{]/.test(text)) throw new Error('a web page instead of data');
        return JSON.parse(text);
    }

    /** Review summary of one Steam app: { desc, pct, total }, null when it has no reviews. Throws when a source fails. */
    async steamReviews(appId) {
        const sources = {
            steam: async () => {
                const json = await this.steamJson(`https://store.steampowered.com/appreviews/${appId}?json=1&language=all&purchase_type=all&num_per_page=0`);
                const q = json?.query_summary;
                if (!q || json.success === 0) throw new Error('no review summary');
                const pos = Number(q.total_positive) || 0, neg = Number(q.total_negative) || 0;
                return pos + neg > 0 ? { desc: String(q.review_score_desc || ''), pct: Math.round((100 * pos) / (pos + neg)), total: pos + neg } : null;
            },
            store: async () => {
                const input = { ids: [{ appid: appId }], context: { language: 'english', country_code: 'US' }, data_request: { include_reviews: true } };
                const json = await this.steamJson(`https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?input_json=${encodeURIComponent(JSON.stringify(input))}`);
                const item = json?.response?.store_items?.[0];
                if (!item || (item.success && item.success !== 1)) throw new Error('no store item');
                const r = item.reviews?.summary_filtered;
                const total = Number(r?.review_count) || 0;
                return total ? { desc: String(r.review_score_label || steamVerdict(Number(r.percent_positive) || 0, total)), pct: Math.round(Number(r.percent_positive) || 0), total } : null;
            },
            steamspy: async () => {
                const json = await this.steamJson(`https://steamspy.com/api.php?request=appdetails&appid=${appId}`);
                if (!json || json.appid == null) throw new Error('no answer');
                const pos = Number(json.positive) || 0, neg = Number(json.negative) || 0;
                return pos + neg > 0 ? { desc: steamVerdict(Math.round((100 * pos) / (pos + neg)), pos + neg), pct: Math.round((100 * pos) / (pos + neg)), total: pos + neg } : null;
            }
        };
        // Start with the source that worked last time.
        const order = [this.ratingVia, 'steam', 'store', 'steamspy'].filter((v, i, a) => v && sources[v] && a.indexOf(v) === i);
        const failures = [];
        for (const via of order) {
            try {
                const rating = await sources[via]();
                this.ratingVia = via;
                return { rating, via };
            } catch (error) {
                failures.push(`${via}: ${error.message}`);
            }
        }
        throw new Error(failures.join('; '));
    }

    /** Steam review summary for each free game (by its Steam page, or by name), kept for 3 days. */
    async rateGames(limit = 25) {
        const now = Date.now();
        const games = this.items.filter(i => i.kind === 'game');
        let done = 0;
        this.ratingStats = { rated: 0, unrated: 0, notOnSteam: 0, failed: 0, via: {} };
        for (const item of games) {
            if (done >= limit) break;
            const key = norm(gameName(item.game || item.title));
            if (!key) continue;
            const cached = this.ratings[key];
            if (cached && now - cached.at < RATING_TTL) continue;
            done++;
            try {
                let appId = item.steamAppId || null;
                if (!appId) {
                    const name = gameName(item.game || item.title);
                    const search = await this.steamJson(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(name.slice(0, 80))}&l=english&cc=US`);
                    const hit = steamMatch(search?.items, name);
                    appId = hit ? Number(hit.id) : null;
                }
                let rating = null, via = null;
                if (appId) ({ rating, via } = await this.steamReviews(appId));
                this.ratings[key] = { appId, rating, at: Date.now() };
                const stats = this.ratingStats;
                if (!appId) stats.notOnSteam++;
                else if (rating) { stats.rated++; stats.via[via] = (stats.via[via] || 0) + 1; }
                else stats.unrated++;
            } catch (error) {
                this.ratingStats.failed++;
                this.log.debug(`Steam rating for "${item.title}" failed: ${error.message}`);
                this.ratings[key] = { appId: null, rating: null, at: Date.now() - RATING_TTL + 3600 * 1000 }; // try again in an hour
            }
            await sleep(1200);
        }
        const st = this.ratingStats;
        if (done) this.log.debug(`Free stuff: Steam ratings for ${done} games: ${st.rated} rated${Object.keys(st.via).length ? ` (${Object.entries(st.via).map(([k, n]) => `${k} ${n}`).join(', ')})` : ''}, ${st.unrated} without reviews, ${st.notOnSteam} not on Steam, ${st.failed} failed.`);
        for (const [key, value] of Object.entries(this.ratings)) if (now - value.at > 4 * RATING_TTL) delete this.ratings[key];
        this.applyLinks();
    }

    /** Popups (and Discord, if on) for new free games, and new giveaways for the user's games. Never on the first check. */
    notifyNew() {
        const st = this.state;
        const view = this.view();
        const fresh = [...view.games, ...view.keys, ...view.giveaways].filter(i => !st.seen[i.id]);
        const now = Date.now();
        for (const item of this.items) if (!st.seen[item.id]) st.seen[item.id] = now;
        if (!st.seeded) { st.seeded = true; this.store.save(); return; }
        let sent = 0;
        for (const item of fresh) {
            if (sent >= NOTIFY_CAP) break;
            if ((item.kind === 'game' || item.kind === 'key') && this.store.settings.notifyFreeGames) { this.notifier?.freeGame?.(item); sent++; }
            else if (item.kind !== 'game' && item.mine && this.store.settings.notifyGiveaways) { this.notifier?.giveaway?.(item); sent++; }
        }
        for (const [id, at] of Object.entries(st.seen)) if (now - at > 120 * 24 * 3600 * 1000) delete st.seen[id];
        this.store.save();
    }

    save() {
        try {
            fs.writeFileSync(this.cacheFile, JSON.stringify({ fetchedAt: this.fetchedAt, items: this.items, upcoming: this.upcoming, links: this.links, ratings: this.ratings }));
        } catch (error) {
            this.log.debug(`Could not save the free games cache: ${error.message}`);
        }
    }

    find(id) { return this.items.find(i => i.id === id) || null; }

    mark(id, what) {
        const st = this.state;
        const now = Date.now();
        if (what === 'claimed') { st.claimed[id] = now; delete st.hidden[id]; }
        else if (what === 'unclaimed') delete st.claimed[id];
        else if (what === 'hidden') st.hidden[id] = now;
        else if (what === 'unhidden') delete st.hidden[id];
        else if (what === 'opened') st.opened[id] = now;
        else return false;
        for (const key of ['claimed', 'hidden', 'opened']) for (const [k, at] of Object.entries(st[key])) if (now - at > 120 * 24 * 3600 * 1000) delete st[key][k];
        this.store.save();
        this.onChange?.();
        return true;
    }

    /** What the window shows, with every filter applied (the window itself never decides). */
    view(launchers = {}) {
        const settings = this.store.settings;
        const st = this.state;
        const games = this.store.data.games.filter(g => g.mine);
        const now = Date.now();
        const level = ['off', 'good', 'great'].includes(settings.freeQuality) ? settings.freeQuality : 'good';
        const out = { games: [], keys: [], keysHidden: 0, filtered: [], giveaways: [], userHidden: [], upcoming: [] };
        const keys = [], hiddenKeys = [];
        for (const raw of this.items) {
            if (raw.endsAt && raw.endsAt <= now) continue;
            const item = {
                id: raw.id, kind: raw.kind, sub: raw.sub, title: raw.title, image: raw.image, worth: raw.worth,
                endsAt: raw.endsAt || null, platforms: raw.platforms, users: raw.users, instructions: raw.instructions,
                url: raw.url || raw.openUrl || null,
                host: hostOf(raw.url || raw.openUrl || ''), official: isOfficial(raw.url, raw.title),
                drmFree: (raw.platforms || []).includes('drmfree'),
                direct: Boolean(raw.url), rating: raw.rating || null, prime: raw.prime,
                claimed: Boolean(st.claimed[raw.id]), opened: Boolean(st.opened[raw.id]), mine: isMine(raw, games),
                store: launcherOf(raw),
                // The app the button opens the page in, when it's installed (else the browser).
                // Never for keys: you get those on the partner site first.
                opens: settings.freeLaunchers !== false && (raw.kind !== 'game' || claimedInStore(raw))
                    ? (raw.steamAppId && launchers.steam ? 'steam' : raw.epicSlug && launchers.epic ? 'epic' : raw.msProductId && launchers.xbox ? 'xbox' : null) : null
            };
            const why = hideReason(raw, settings);
            if (why) continue;
            if (st.hidden[raw.id]) { out.userHidden.push({ id: item.id, title: item.title, kind: raw.kind === 'game' && !claimedInStore(raw) ? 'key' : item.kind }); continue; }
            if (raw.kind === 'game') {
                const q = judgeQuality(raw, level);
                item.tier = tierOf(raw);
                item.unrated = Boolean(q.unrated) || item.tier === 'unrated';
                if (!claimedInStore(raw)) {
                    // A game key from a partner site: its own list, only with "Game keys" on (bad games left out).
                    if (!q.ok) continue;
                    (settings.freeKeys ? keys : hiddenKeys).push({ ...item, kind: 'key', isKey: true });
                    continue;
                }
                if (!q.ok) { out.filtered.push({ ...item, why: q.why }); continue; }
                out.games.push(item);
            } else {
                out.giveaways.push(item);
            }
        }
        // Never the same game twice. Two entries for one store game: keep the one with the best data.
        const better = (a, b) => (b.direct - a.direct) || ((b.rating ? 1 : 0) - (a.rating ? 1 : 0)) || ((b.worth || 0) - (a.worth || 0));
        const unique = list => {
            const seen = new Map();
            for (const g of [...list].sort(better)) if (!seen.has(norm(g.title))) seen.set(norm(g.title), g);
            return list.filter(g => seen.get(norm(g.title)) === g);
        };
        out.games = unique(out.games);
        out.filtered = unique(out.filtered).filter(g => !out.games.some(x => norm(x.title) === norm(g.title)));
        // A key for a game that's free in a store is left out too (and one key per game).
        const inStore = new Set([...out.games, ...out.filtered].map(g => norm(g.title)));
        out.keys = unique(keys.filter(k => !inStore.has(norm(k.title))));
        out.keysHidden = unique(hiddenKeys.filter(k => !inStore.has(norm(k.title)))).length;
        out.keys.sort((a, b) => a.claimed - b.claimed || TIER[b.tier] - TIER[a.tier] || (b.worth || 0) - (a.worth || 0));
        out.games.sort((a, b) => a.claimed - b.claimed || TIER[b.tier] - TIER[a.tier] || (b.worth || 0) - (a.worth || 0) || (a.endsAt || Infinity) - (b.endsAt || Infinity));
        out.filtered.sort((a, b) => (b.worth || 0) - (a.worth || 0));
        out.giveaways.sort((a, b) => a.claimed - b.claimed || b.mine - a.mine || b.users - a.users);
        out.upcoming = this.upcoming.filter(u => u.endsAt > now && !u.mystery).map(u => ({
            id: u.id, title: u.title, image: u.image, worth: u.worth, startsAt: u.startsAt, endsAt: u.endsAt
        }));
        if (!settings.freeEpic) out.upcoming = [];
        out.worth = Math.round([...out.games, ...out.keys, ...out.giveaways].filter(i => !i.claimed).reduce((sum, i) => sum + (i.worth || 0), 0));
        return out;
    }

    /** The link to open for a giveaway: the launcher's store page when installed, else the web page. */
    openTarget(id, launchers = {}) {
        const item = this.find(id);
        if (!item) return null;
        if (this.store.settings.freeLaunchers !== false && (item.kind !== 'game' || claimedInStore(item))) {
            if (item.steamAppId && launchers.steam) return `steam://store/${item.steamAppId}`;
            if (item.epicSlug && launchers.epic) return `com.epicgames.launcher://store/product/${item.epicSlug}`;
            if (item.msProductId && launchers.xbox) return `ms-windows-store://pdp/?productid=${item.msProductId}`;
        }
        const url = item.url || item.openUrl;
        if (!url || !/^https:\/\//i.test(url) || onHost(hostOf(url), BLOCKED)) return null;
        return url;
    }
}

module.exports = {
    Freebies,
    // exported for tests
    fromGamerPower, fromEpic, merge, parsePlatforms, parseWhen, parseWorth, cleanTitle, gameName, plainText,
    forwardTarget, storeIds, hideReason, isOfficial, steamMatch, steamVerdict, judgeQuality, isMine, tierOf, hostOf, claimedInStore, launcherOf, LAUNCHERS, OFFICIAL, BLOCKED, STORES
};
