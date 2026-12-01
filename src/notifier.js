// Desktop + Discord webhook notifications. Discord embeds follow the same style as the
// Drop Notifier bot: one embed per reward with the big reward picture, box art in the corner,
// "Ends <relative time>", watch time, and a link button. Ended campaigns get edited to grey.
const { Notification, nativeImage } = require('electron');
const { Store } = require('./store');
const I18N = require('../renderer/i18n.js');

const COLORS = { twitch: 0x9146FF, kick: 0x53FC18, claimed: 0x2ECC71, expired: 0x4E5058, warn: 0xF1C40F, error: 0xE74C3C };
const ENDING_SOON_MS = 24 * 60 * 60 * 1000;

class Notifier {
    constructor({ store, log, onNavigate }) {
        this.store = store;
        this.log = log;
        this.onNavigate = onNavigate;
        this.problemSent = new Set();
    }

    get settings() { return this.store.settings; }
    /** Translator for the language picked in Settings. */
    get t() { return I18N.make(this.settings.language || 'en'); }

    // ---- desktop ---------------------------------------------------------------
    async desktop(title, body, imageUrl, page = 'home') {
        try {
            if (!this.settings.desktopNotify || !Notification.isSupported()) return;
            let icon;
            if (https(imageUrl)) {
                try {
                    const response = await fetch(imageUrl, { signal: AbortSignal.timeout(8000) });
                    const image = response.ok ? nativeImage.createFromBuffer(Buffer.from(await response.arrayBuffer())) : null;
                    icon = image && !image.isEmpty() ? image : undefined;
                } catch {
                    icon = undefined;
                }
            }
            const notification = new Notification({ title: String(title).slice(0, 120), body: String(body || '').slice(0, 300), icon, silent: false });
            notification.on('click', () => this.onNavigate?.(page));
            notification.show();
        } catch (error) {
            this.log.debug(`Windows notification failed: ${error.message}`);
        }
    }

    // ---- discord ---------------------------------------------------------------
    webhookUrl() {
        const url = (this.settings.discordWebhook || '').trim();
        return /^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+/i.test(url) ? url.split('?')[0] : null;
    }

    async discord(payload, { messageId, edit = false } = {}) {
        const base = this.webhookUrl();
        if (!base) return null;
        const body = { username: 'DropMiner', allowed_mentions: { parse: ['roles', 'everyone', 'users'] }, ...payload };
        const send = async withComponents => {
            const url = edit
                ? `${base}/messages/${messageId}${withComponents ? '?with_components=true' : ''}`
                : `${base}?wait=true${withComponents ? '&with_components=true' : ''}`;
            const data = withComponents ? body : { ...body, components: undefined };
            return fetch(url, {
                method: edit ? 'PATCH' : 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(data),
                signal: AbortSignal.timeout(15000)
            });
        };
        try {
            let response = await send(Boolean(body.components));
            if (response.status === 400 && body.components) response = await send(false);
            if (response.status === 429) {
                const retry = Number((await response.json().catch(() => ({}))).retry_after) || 2;
                await new Promise(r => setTimeout(r, retry * 1000 + 250));
                response = await send(false);
            }
            if (!response.ok) {
                const text = (await response.text().catch(() => '')).slice(0, 200);
                this.log.warn(`Discord webhook HTTP ${response.status}: ${text}`);
                if (response.status === 401 || response.status === 404) this.log.warn('The Discord webhook link no longer works (deleted or wrong). Paste a new one in Notifications.');
                return null;
            }
            return edit ? { id: messageId } : await response.json();
        } catch (error) {
            this.log.warn(`Discord webhook failed: ${error.message}`);
            return null;
        }
    }

    async testDiscord() {
        const t = this.t;
        if (!this.webhookUrl()) return { ok: false, error: 'That is not a Discord webhook URL.' };
        const sample = {
            platform: 'twitch',
            id: 'test',
            name: 'Test campaign',
            endAt: Date.now() + 3 * 24 * 3600 * 1000,
            game: { name: 'DropMiner', image: null },
            channels: [],
            rewards: [{ id: 't', name: t('Notifications are working!'), required: 60, image: null }]
        };
        const result = await this.discord(this.campaignPayload(sample, false, t('Test message from DropMiner')));
        return result ? { ok: true } : { ok: false, error: 'Discord did not accept the message (check the URL).' };
    }

    // ---- embeds ----------------------------------------------------------------
    links(campaign, t = this.t) {
        if (campaign.platform === 'kick') {
            const solo = campaign.channels.length === 1 ? campaign.channels[0] : null;
            return solo
                ? { label: t('Go to {name}’s channel', { name: solo.displayName }), url: `https://kick.com/${encodeURIComponent(solo.login)}` }
                : { label: t('Kick Drops page'), url: campaign.game.slug ? `https://kick.com/category/${encodeURIComponent(campaign.game.slug)}` : 'https://kick.com/drops' };
        }
        const solo = campaign.channels.length === 1 ? campaign.channels[0] : null;
        if (solo) return { label: t('Go to {name}’s channel', { name: solo.displayName }), url: `https://www.twitch.tv/${encodeURIComponent(solo.login)}` };
        const slug = campaign.game.slug || String(campaign.game.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        return { label: t('Find streams with Drops'), url: `https://www.twitch.tv/directory/category/${encodeURIComponent(slug)}?filter=drops` };
    }

    campaignPayload(campaign, expired, content) {
        const t = this.t;
        const endUnix = campaign.endAt ? Math.floor(campaign.endAt / 1000) : null;
        const platformName = campaign.platform === 'kick' ? 'Kick' : 'Twitch';
        const link = this.links(campaign, t);
        const rewards = (campaign.rewards?.length ? campaign.rewards : [{ id: 'campaign', name: campaign.name || 'Drops', image: null, required: 0 }]).slice(0, 10);
        const embeds = rewards.map((reward, index) => {
            const embed = {
                color: expired ? COLORS.expired : COLORS[campaign.platform],
                title: truncate(expired ? `~~${reward.name}~~` : reward.name, 256),
                url: link.url
            };
            if (index === 0) {
                embed.author = { name: `${campaign.game.name}  •  ${expired ? t('Drop expired') : t('Drop active')}  •  ${platformName}`, url: link.url };
                if (https(campaign.game.image)) embed.author.icon_url = campaign.game.image;
                const lines = [];
                if (campaign.name && campaign.name !== reward.name) lines.push(`*${escapeMd(campaign.name)}*`, '');
                if (expired) lines.push(`⛔ ${t('This Drop has ended and can no longer be earned.')}`);
                else if (campaign.channels.length === 1) lines.push(`📺 ${t('Only earnable while watching {channel}.', { channel: `**${escapeMd(campaign.channels[0].displayName)}**` })}`);
                else if (campaign.channels.length > 1) lines.push(`📺 ${t('Earnable on {channels}.', { channels: t.n(campaign.channels.length, 'channel') })}`);
                else lines.push(`🟢 ${t('Earnable now on any channel streaming this game with Drops enabled.')}`);
                embed.description = lines.join('\n');
            }
            const fields = [];
            if (endUnix) fields.push(expired ? { name: t('Ended'), value: `<t:${endUnix}:R>`, inline: true } : { name: t('Ends'), value: `<t:${endUnix}:R>\n<t:${endUnix}:f>`, inline: true });
            if (reward.required > 0) fields.push({ name: t('Watch time'), value: formatWatch(reward.required, t), inline: true });
            if (index === 0 && campaign.channels.length > 1) {
                const shown = campaign.channels.slice(0, 8).map(ch => ch.displayName).join(', ');
                fields.push({ name: t('Channels ({n})', { n: campaign.channels.length }), value: truncate(shown + (campaign.channels.length > 8 ? ` ${t('and {n} more', { n: campaign.channels.length - 8 })}` : ''), 1024) });
            }
            embed.fields = fields;
            if (https(reward.image)) embed.image = { url: enlarge(reward.image) };
            if (https(campaign.game.image)) embed.thumbnail = { url: campaign.game.image };
            if (index === rewards.length - 1) {
                embed.footer = { text: `${platformName} Drops  •  DropMiner${expired ? `  •  ${t('Ended')}` : ''}` };
                embed.timestamp = new Date().toISOString();
            }
            return embed;
        });
        const payload = { content: content || null, embeds };
        if (!expired) {
            payload.components = [{ type: 1, components: [{ type: 2, style: 5, label: truncate(link.label, 80), url: link.url, emoji: { name: '📺' } }] }];
        } else {
            payload.components = [];
        }
        return payload;
    }

    // ---- events ----------------------------------------------------------------
    /** Called whenever the campaign catalog changes. Announces new campaigns for games you follow. */
    async catalogUpdated(campaigns) {
        if (this.updating) { this.updateAgain = campaigns; return; }
        this.updating = true;
        try {
            await this.processCatalog(campaigns);
        } finally {
            this.updating = false;
        }
        if (this.updateAgain) {
            const next = this.updateAgain;
            this.updateAgain = null;
            await this.catalogUpdated(next);
        }
    }

    async processCatalog(campaigns) {
        const now = Date.now();
        const notifyKeys = new Set(this.store.data.games.filter(g => g.notify).map(g => g.key));
        const notified = this.store.data.notified;
        const t = this.t;
        let changed = false;
        let announced = 0; // at most 8 messages at once (for example right after adding several games)

        for (const campaign of campaigns) {
            const active = campaign.status === 'ACTIVE' && (!campaign.endAt || campaign.endAt > now) && (!campaign.startAt || campaign.startAt <= now);
            const key = `${campaign.platform}:${campaign.id}`;
            const gameKey = Store.gameKey(campaign.game.name);
            if (!active || !notifyKeys.has(gameKey) || notified[key]) continue;
            // At most 8 announcements per update; the rest go out with the next update a few minutes later.
            if (this.settings.notifyNewCampaigns && announced >= 8) continue;
            notified[key] = { at: now, endsAt: campaign.endAt, game: campaign.game.name, snapshot: slim(campaign) };
            changed = true;
            if (this.settings.notifyNewCampaigns) {
                announced += 1;
                const mention = (this.settings.discordMention || '').trim();
                const platformName = campaign.platform === 'kick' ? 'Kick' : 'Twitch';
                const message = await this.discord(this.campaignPayload(campaign, false, mention ? `${mention} ${t('New {game} drops on {platform}!', { game: `**${campaign.game.name}**`, platform: platformName })}` : null));
                if (message?.id) notified[key].messageId = message.id;
                const rewardNames = campaign.rewards.map(r => r.name).slice(0, 3).join(', ');
                this.desktop(t('New {game} drops ({platform})', { game: campaign.game.name, platform: platformName }), `${campaign.name}\n${rewardNames}`, campaign.rewards[0]?.image || campaign.game.image, 'campaigns');
            }
        }

        // Ending soon: unclaimed rewards on a campaign you mine/notify that ends within 24h.
        if (this.settings.notifyEndingSoon) {
            for (const campaign of campaigns) {
                const key = `${campaign.platform}:${campaign.id}`;
                if (!notified[key] || this.store.data.endingWarned[key] || !campaign.endAt) continue;
                const left = campaign.endAt - now;
                const unclaimed = campaign.rewards.filter(r => !r.claimed);
                if (left > 0 && left < ENDING_SOON_MS && unclaimed.length && campaign.rewards.some(r => r.current != null)) {
                    this.store.data.endingWarned[key] = true;
                    changed = true;
                    const text = t('{game}: “{campaign}” ends in {time} with {n} reward(s) not claimed yet.', { game: campaign.game.name, campaign: campaign.name, time: timeLeft(left, t), n: unclaimed.length });
                    this.desktop(t('Drops ending soon'), text, campaign.game.image, 'campaigns');
                    this.discord({ embeds: [{ color: COLORS.warn, title: `⏳ ${t('Drops ending soon')}`, description: text }] });
                }
            }
        }

        // Expired: edit the Discord message to the grey "Drop expired" version, like the bot.
        for (const [key, entry] of Object.entries(notified)) {
            if (!entry.endsAt || entry.endsAt > now || entry.expired) continue;
            entry.expired = true;
            changed = true;
            if (entry.messageId && entry.snapshot && this.settings.expireDiscordMessages) {
                await this.discord(this.campaignPayload(entry.snapshot, true), { messageId: entry.messageId, edit: true });
            }
        }
        // Forget very old entries.
        for (const [key, entry] of Object.entries(notified)) {
            if (entry.endsAt && entry.endsAt < now - 14 * 86400000) { delete notified[key]; delete this.store.data.endingWarned[key]; changed = true; }
        }
        if (changed) this.store.save();
    }

    // ---- free games and giveaways ------------------------------------------------------
    freebieLine(item) {
        const t = this.t;
        const parts = [];
        if (item.worth) parts.push(t('Usually {price}', { price: `$${item.worth.toFixed(2)}` }));
        if (item.endsAt) parts.push(t('Free until {date}', { date: new Date(item.endsAt).toLocaleDateString(t.locale, { day: 'numeric', month: 'short' }) }));
        return parts.join('  •  ');
    }

    freebieDiscord(item, heading) {
        if (!this.settings.freeDiscord || !https(item.url)) return;
        const t = this.t;
        const embed = {
            color: 0xF5C518,
            author: { name: heading },
            title: `🎁 ${truncate(item.title, 240)}`,
            url: item.url,
            description: [this.freebieLine(item), item.host ? t('Claim on {site}', { site: item.host }) : ''].filter(Boolean).join('\n'),
            footer: { text: 'DropMiner  •  data by GamerPower' },
            timestamp: new Date().toISOString()
        };
        if (https(item.image)) embed.image = { url: item.image };
        this.discord({ embeds: [embed] });
    }

    /** A new free-to-keep game that passed the quality filter. */
    freeGame(item) {
        const t = this.t;
        this.desktop(t('Free game: {title}', { title: item.title }), this.freebieLine(item), item.image, 'free');
        this.freebieDiscord(item, t('Free game'));
    }

    /** A new giveaway (skin, item, DLC, beta) for one of the user's games. */
    giveaway(item) {
        const t = this.t;
        this.desktop(t('Free for your game: {title}', { title: item.title }), this.freebieLine(item) || t('Open Giveaways to claim it.'), item.image, 'giveaways');
        this.freebieDiscord(item, t('Giveaway'));
    }

    claimed(account, campaign, reward) {
        if (!this.settings.notifyClaims) return;
        const t = this.t;
        const platformName = account.platform === 'kick' ? 'Kick' : 'Twitch';
        this.desktop(t('Drop claimed: {reward}', { reward: reward.name }), `${campaign.game.name}, ${account.login} (${platformName})`, reward.image, 'home');
        const embed = {
            color: COLORS.claimed,
            author: { name: `${campaign.game.name}  •  ${t('Drop claimed')}  •  ${platformName}` },
            title: `✅ ${truncate(reward.name, 240)}`,
            description: `${t('Claimed automatically for {login}.', { login: `**${escapeMd(account.login)}**` })}\n*${escapeMd(campaign.name)}*`,
            footer: { text: 'DropMiner' },
            timestamp: new Date().toISOString()
        };
        if (https(campaign.game.image)) { embed.thumbnail = { url: campaign.game.image }; embed.author.icon_url = campaign.game.image; }
        if (https(reward.image)) embed.image = { url: enlarge(reward.image) };
        this.discord({ embeds: [embed] });
    }

    /** A reward is finished but auto-claim is off. */
    ready(account, campaign, reward) {
        if (!this.settings.notifyClaims) return;
        const t = this.t;
        const platformName = account.platform === 'kick' ? 'Kick' : 'Twitch';
        this.desktop(t('Ready to claim: {reward}', { reward: reward.name }), t('{game}, {login} ({platform}). Auto-claim is off.', { game: campaign.game.name, login: account.login, platform: platformName }), reward.image, 'home');
        this.discord({ embeds: [{ color: COLORS.warn, title: `🎁 ${t('Ready to claim: {reward}', { reward: truncate(reward.name, 230) })}`, description: t('{login} finished it in {campaign} ({game}). Auto-claim is off, so claim it yourself.', { login: `**${escapeMd(account.login)}**`, campaign: `*${escapeMd(campaign.name)}*`, game: escapeMd(campaign.game.name) }), footer: { text: 'DropMiner' } }] });
    }

    /** A claim failed, e.g. because the game account isn't linked. Sent once per campaign. */
    claimProblem(account, campaign, reward, vars) {
        const key = `${account.id}:claim:${campaign.id}`;
        if (this.problemSent.has(key)) return;
        this.problemSent.add(key);
        const t = this.t;
        const message = t('Can’t claim “{reward}”: your {owner} account isn’t linked to {platform} ({login}). Link it, then the reward can be claimed.', vars);
        this.desktop(t('Can’t claim {reward}', { reward: reward.name }), message, reward.image, 'home');
        const embed = { color: COLORS.warn, title: `🔗 ${t('Link your {owner} account', { owner: escapeMd(campaign.owner || campaign.game.name) })}`, description: message, footer: { text: 'DropMiner' } };
        const payload = { embeds: [embed] };
        if (campaign.linkUrl) payload.components = [{ type: 1, components: [{ type: 2, style: 5, label: t('Link account'), url: campaign.linkUrl }] }];
        this.discord(payload);
    }

    accountProblem(account, text) {
        if (!this.settings.notifyAccountProblems) return;
        const key = `${account.id}:${text}`;
        if (this.problemSent.has(key)) return;
        this.problemSent.add(key);
        const t = this.t;
        this.desktop(t('{login}: action needed', { login: account.login }), t(text), null, 'accounts');
        this.discord({ embeds: [{ color: COLORS.error, title: `⚠️ ${account.login} (${account.platform})`, description: t(text) }] });
    }

    clearProblems(accountId) {
        for (const key of [...this.problemSent]) if (key.startsWith(`${accountId}:`)) this.problemSent.delete(key);
    }
}

function slim(campaign) {
    return {
        platform: campaign.platform, id: campaign.id, name: campaign.name, endAt: campaign.endAt,
        game: campaign.game, channels: campaign.channels.slice(0, 10),
        rewards: campaign.rewards.slice(0, 10).map(r => ({ id: r.id, name: r.name, image: r.image, required: r.required }))
    };
}

function https(url) { return typeof url === 'string' && /^https:\/\//i.test(url); }
function truncate(text, max) { const value = String(text); return value.length > max ? value.slice(0, max - 1) + '…' : value; }
function escapeMd(text) { return String(text).replace(/([\\*_`~|[\]()])/g, '\\$1'); }
function formatWatch(total, t) {
    const h = Math.floor(total / 60), m = total % 60, parts = [];
    if (h) parts.push(t.n(h, 'hour'));
    if (m) parts.push(t.n(m, 'minute'));
    return parts.join(' ') || t.unit('min', 1);
}
/** "5h 20m" style, in the chosen language. */
function timeLeft(ms, t) {
    const m = Math.max(0, Math.floor(ms / 60000)), h = Math.floor(m / 60), mm = m % 60;
    if (!h) return t.unit('min', mm);
    return mm ? `${t.unit('h', h)} ${t.unit('m', mm)}` : t.unit('h', h);
}
function enlarge(url) {
    const params = new URLSearchParams({ url, w: '512', h: '512', fit: 'contain', cbg: '00000000', output: 'png' });
    return `https://wsrv.nl/?${params}`;
}

module.exports = { Notifier };
