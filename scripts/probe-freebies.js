// Runs DropMiner's free games engine against the real sites from this PC and writes probe-free.txt.
// Nothing is claimed or opened: it only reads the public lists. Used before publishing 2.8.
const fs = require('fs');
const os = require('os');
const path = require('path');
const F = require('../src/freebies');

const lines = [];
const say = text => { console.log(text); lines.push(text); };
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 DropMiner';

(async () => {
    say(`DropMiner free games probe, ${new Date().toISOString()}, Node ${process.version}`);
    // 1. The raw GamerPower answer, and what its tracked links do.
    let raw = [];
    try {
        const response = await fetch('https://www.gamerpower.com/api/giveaways', { headers: { Accept: 'application/json', 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
        say(`GamerPower: HTTP ${response.status}`);
        raw = await response.json();
        const count = key => Object.entries(raw.reduce((m, g) => ((m[g[key]] = (m[g[key]] || 0) + 1), m), {})).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, n]) => `${k} (${n})`).join(', ');
        say(`  ${raw.length} giveaways. Types: ${count('type')}`);
        say(`  Platforms: ${count('platforms')}`);
        say(`  First entry: ${JSON.stringify(raw[0]).slice(0, 900)}`);
    } catch (error) {
        say(`GamerPower failed: ${error.message}`);
    }
    for (const g of raw.slice(0, 3)) {
        let url = g.open_giveaway_url;
        say(`Link test "${g.title}":`);
        for (let hop = 0; hop < 5 && url; hop++) {
            try {
                const response = await fetch(url, { redirect: 'manual', headers: { 'User-Agent': UA, Accept: 'text/html,*/*' }, signal: AbortSignal.timeout(15000) });
                const location = response.headers.get('location');
                if (location) { say(`  ${response.status} -> ${location.slice(0, 200)}`); url = new URL(location, url).href; if (!/gamerpower\.com/i.test(url)) break; continue; }
                const html = await response.text();
                say(`  ${response.status} page, ${html.length} chars, forward target: ${F.forwardTarget(html) || 'none found'}`);
                const refresh = /<meta[^>]+refresh[^>]*>/i.exec(html); if (refresh) say(`  meta: ${refresh[0].slice(0, 200)}`);
                const script = /location[^;]{0,200}/i.exec(html); if (script) say(`  script: ${script[0].slice(0, 200)}`);
                break;
            } catch (error) {
                say(`  failed: ${error.message}`);
                break;
            }
        }
    }
    // 2. The whole engine, exactly as the app runs it.
    const store = {
        data: { games: [{ name: 'Overwatch', mine: true }, { name: 'Fortnite', mine: true }, { name: 'Rust', mine: true }], freebies: undefined },
        settings: { freebies: true, freeQuality: 'good', freeSteam: true, freeEpic: true, freeGog: true, freeUbisoft: true, freeItch: true, freeOtherPc: true,
            freeEa: true, freeBattlenet: true, freeRiot: true, freeXbox: true, freeRockstar: true, freeKeys: true,
            freeConsoles: false, freeMobile: false, freePrime: false, freeWeekends: false, freeOfficialOnly: false, freeLaunchers: true,
            notifyFreeGames: true, notifyGiveaways: true, freeDiscord: false },
        save() {}
    };
    const log = { info: m => say(`info  ${m}`), warn: m => say(`warn  ${m}`), debug: m => say(`debug ${m}`) };
    const cacheFile = path.join(os.tmpdir(), 'dropminer-probe-cache.json');
    fs.rmSync(cacheFile, { force: true });
    const engine = new F.Freebies({ store, log, notifier: { freeGame() {}, giveaway() {} }, onChange() {}, cacheFile });
    say('Running the engine (finding real links and Steam ratings, about a minute)...');
    await engine.refresh({ force: true });
    const view = engine.view({ steam: true, epic: true });
    say(`Result: ${view.games.length} free games shown, ${view.keys.length} game keys, ${view.filtered.length} hidden by the quality filter, ${view.giveaways.length} giveaways, ${view.upcoming.length} free next on Epic, about $${view.worth}.`);
    const price = g => (g.worth ? `$${g.worth}` : 'no price');
    for (const g of view.games) say(`  GAME  ${g.title} | ${price(g)} | ends ${g.endsAt ? new Date(g.endsAt).toISOString().slice(0, 16) : '-'} | launcher ${g.store || '?'} | ${g.host} | ${g.rating ? `${g.rating.desc} ${g.rating.pct}% of ${g.rating.total}` : 'no rating'} | opens in ${g.opens || 'browser'}`);
    for (const g of view.keys) say(`  KEY   ${g.title} | ${price(g)} | ${g.store ? `redeem in ${g.store}` : g.drmFree ? 'DRM-free, no launcher' : 'claimed on the site'} | get it on ${g.host} | ${g.rating ? `${g.rating.desc} ${g.rating.pct}%` : 'no rating'}`);
    for (const g of view.filtered) say(`  HIDDEN ${g.title} | ${price(g)} | ${g.why} | ${g.rating ? `${g.rating.desc} ${g.rating.pct}% of ${g.rating.total}` : 'no rating'}`);
    for (const g of view.upcoming) say(`  NEXT  ${g.title} from ${new Date(g.startsAt).toISOString().slice(0, 10)}`);
    for (const g of view.giveaways.slice(0, 30)) say(`  GIFT  [${g.sub}] ${g.title} | goes to ${g.store || '?'} | ${g.host || '-'} | direct ${g.direct} | official ${g.official} | mine ${g.mine}`);
    const games = engine.items.filter(i => i.kind === 'game'), rated = games.filter(i => i.rating).length;
    say(`Steam ratings: ${rated} of ${games.length} free games have one (source that worked: ${engine.ratingVia || 'none'}).`);
    const all = engine.items.length, found = engine.items.filter(i => i.url).length;
    say(`Real links found: ${found} of ${all} (the rest get looked up on the next checks).`);
    const reasons = engine.items.map(i => F.hideReason(i, store.settings)).filter(Boolean);
    say(`Left out by the rules: ${Object.entries(reasons.reduce((m, r) => ((m[r] = (m[r] || 0) + 1), m), {})).map(([k, n]) => `${k} ${n}`).join(', ') || 'nothing'}`);
    fs.writeFileSync(path.join(__dirname, '..', 'probe-free.txt'), lines.join('\n'));
    console.log('\nSaved probe-free.txt in the DropMiner folder.');
})().catch(error => {
    say(`Probe crashed: ${error.stack || error}`);
    try { fs.writeFileSync(path.join(__dirname, '..', 'probe-free.txt'), lines.join('\n')); } catch { /* nothing more to do */ }
});
