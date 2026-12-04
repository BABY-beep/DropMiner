// Tells repeatable rewards (loot boxes, chests, boosts, currency) apart from one-time cosmetics
// (skins, sprays, emotes...). Repeatable rewards can be earned again in every campaign; a cosmetic
// you already own is skipped.

const REPEATABLE = [
    /loot\s*box/i, /\bbox(es)?\b/i, /\bchests?\b/i, /\bcrates?\b/i, /\bcases?\b/i, /\bcapsules?\b/i,
    /\bpacks?\b/i, /\bbundles?\b/i, /\bboost(er|s)?\b/i, /\bxp\b/i, /\bexp\b/i, /experience/i,
    /\bcoins?\b/i, /\bcredits?\b/i, /currency/i, /\bgems?\b/i, /crystals?/i, /\btokens?\b/i,
    /tickets?/i, /\bkeys?\b/i, /\bcaches?\b/i, /supply/i, /materials?/i, /\bpotions?\b/i,
    /\bscrolls?\b/i, /vouchers?/i, /\borbs?\b/i, /\bshards?\b/i, /\bfragments?\b/i, /\bsilver\b/i, /\bpoints?\b/i,
    /\btier skips?\b/i, /\bhour reward\b/i, /(^|\s)[x×*]\s?\d+/i, /\d+\s?[x×]\b/i, /\b\d+\s*(min|minute|hour|hr|day)s?\b/i
];

const ONE_TIME = [
    /skin/i, /spray/i, /emote/i, /\bicon\b/i, /name\s*card/i, /\btitle\b/i, /banner/i, /charm/i,
    /sticker/i, /avatar/i, /portrait/i, /\bframe\b/i, /outfit/i, /costume/i, /\bwrap\b/i,
    /back\s*bling/i, /glider/i, /pickaxe/i, /emoticon/i, /loading screen/i, /contrail/i,
    /highlight intro/i, /victory pose/i, /voice line/i, /souvenir/i, /nameplate/i, /\bmount\b/i,
    /\bpet\b/i, /cosmetic/i, /\bdance\b/i, /emblem/i, /\bbadge\b/i, /colou?rs\b/i, /helmet/i,
    /\bhat\b/i, /beanie/i, /\bmask\b/i, /hoodie/i, /jacket/i, /\bshirt\b/i, /\bcape\b/i
];

/** True when a reward can be earned again (loot box, chest, boost...). Unknown names count as repeatable. */
function isRepeatable(name) {
    const text = String(name || '');
    if (REPEATABLE.some(re => re.test(text))) return true;
    if (ONE_TIME.some(re => re.test(text))) return false;
    return true; // when unsure, keep earning it rather than miss something
}

module.exports = { isRepeatable };
