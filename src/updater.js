// Checks GitHub Releases for a newer DropMiner, shows its patch notes, and installs it on request.
// The release only needs the "DropMiner Setup x.y.z.exe" file attached and the patch notes as its text.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const CHECK_EVERY = 6 * 60 * 60 * 1000;

/** "2.10.1" > "2.9.3" */
function newer(a, b) {
    const pa = String(a).replace(/^v/i, '').split(/[.-]/).map(n => parseInt(n, 10) || 0);
    const pb = String(b).replace(/^v/i, '').split(/[.-]/).map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
    }
    return false;
}

class Updater extends EventEmitter {
    /** repo: "owner/name" on GitHub. */
    constructor({ repo, current, tempDir, log }) {
        super();
        this.repo = /^[\w.-]+\/[\w.-]+$/.test(repo || '') ? repo : null;
        this.current = current;
        this.tempDir = tempDir;
        this.log = log;
        this.state = { status: this.repo ? 'idle' : 'off', current, checkedAt: null };
        this.notified = null;
    }

    set(patch) {
        Object.assign(this.state, patch);
        this.emit('change', this.state);
    }

    start() {
        if (!this.repo) return;
        setTimeout(() => this.check().catch(() => {}), 30 * 1000);
        this.timer = setInterval(() => this.check().catch(() => {}), CHECK_EVERY);
    }

    stop() { clearInterval(this.timer); }

    async check({ manual = false } = {}) {
        if (!this.repo) return this.state;
        if (this.state.status === 'downloading') return this.state;
        this.set({ status: 'checking', error: null });
        try {
            const response = await fetch(`https://api.github.com/repos/${this.repo}/releases/latest`, {
                headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'DropMiner' },
                signal: AbortSignal.timeout(20000)
            });
            if (response.status === 404) {
                this.set({ status: 'latest', checkedAt: Date.now() });
                return this.state;
            }
            if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
            const release = await response.json();
            const version = String(release.tag_name || release.name || '').replace(/^v/i, '');
            const asset = (release.assets || []).find(a => /setup.*\.exe$/i.test(a.name)) || (release.assets || []).find(a => /\.exe$/i.test(a.name));
            // Only installers from this GitHub account. Any of its repos: a renamed repo hands out links with its new name.
            const owner = this.repo.split('/')[0].replace(/[.]/g, '\\.');
            const fromOwner = new RegExp(`^https://github\\.com/${owner}/(?!\\.\\.?/)[\\w.-]+/releases/download/`, 'i');
            if (version && newer(version, this.current) && asset && fromOwner.test(String(asset.browser_download_url))) {
                this.set({
                    status: 'available',
                    checkedAt: Date.now(),
                    version,
                    notes: String(release.body || '').slice(0, 6000),
                    url: asset.browser_download_url,
                    size: asset.size || 0,
                    fileName: asset.name,
                    page: release.html_url || null,
                    publishedAt: release.published_at ? Date.parse(release.published_at) : null
                });
                if (this.notified !== version) {
                    this.notified = version;
                    this.log.info(`DropMiner ${version} is available.`);
                    this.emit('available', this.state);
                }
            } else {
                this.set({ status: 'latest', checkedAt: Date.now() });
                if (manual) this.log.info('DropMiner is up to date.');
            }
        } catch (error) {
            this.log.warn(`Update check failed: ${error.message}`);
            this.set({ status: this.state.version && newer(this.state.version, this.current) ? 'available' : 'error', error: error.message, checkedAt: Date.now() });
        }
        return this.state;
    }

    /** Downloads the new installer and starts it. onReady() is called right before DropMiner should quit. */
    async install(onReady) {
        if (this.state.status !== 'available' || !this.state.url) throw new Error('No update to install.');
        const file = path.join(this.tempDir, `DropMiner-Setup-${this.state.version.replace(/[^\w.-]/g, '')}.exe`);
        this.set({ status: 'downloading', progress: 0 });
        try {
            const response = await fetch(this.state.url, { headers: { 'User-Agent': 'DropMiner' }, signal: AbortSignal.timeout(15 * 60 * 1000) });
            if (!response.ok || !response.body) throw new Error(`Download failed (HTTP ${response.status})`);
            const total = Number(response.headers.get('content-length')) || this.state.size || 0;
            const out = fs.createWriteStream(file);
            const reader = response.body.getReader();
            let done = 0;
            let lastEmit = 0;
            for (;;) {
                const chunk = await reader.read();
                if (chunk.done) break;
                done += chunk.value.length;
                if (!out.write(Buffer.from(chunk.value))) await new Promise(r => out.once('drain', r));
                if (total && Date.now() - lastEmit > 250) {
                    lastEmit = Date.now();
                    this.set({ progress: Math.min(0.99, done / total) });
                }
            }
            await new Promise((resolve, reject) => out.end(error => (error ? reject(error) : resolve())));
            if (this.state.size && done !== this.state.size) throw new Error('The download was incomplete. Try again.');
            this.set({ progress: 1, status: 'installing' });
            this.log.info(`Starting the DropMiner ${this.state.version} installer.`);
            // Same switches electron-updater uses: --updated (this is an update), /S (no setup window),
            // --force-run (start DropMiner again when the install is done).
            const child = spawn(file, ['--updated', '/S', '--force-run'], { detached: true, stdio: 'ignore' });
            child.on('error', error => this.log.error(`Installer did not start: ${error.message}`));
            child.unref();
            setTimeout(() => onReady?.(), 800);
        } catch (error) {
            fs.rmSync(file, { force: true });
            this.set({ status: 'available', progress: null, error: error.message });
            throw error;
        }
    }
}

module.exports = { Updater, newer };
