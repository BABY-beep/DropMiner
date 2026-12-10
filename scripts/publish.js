// Publishes a new DropMiner version to GitHub so every user gets it through "Check for updates".
// Run it with publish.bat. Steps: GitHub login check -> version -> patch note -> build -> upload.
// Uses the GitHub CLI (gh). Your GitHub login is kept by gh in Windows Credential Manager,
// never in this folder.
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn, spawnSync } = require('child_process');
const { newer } = require('../src/updater');

const root = path.join(__dirname, '..');
const pkgFile = path.join(root, 'package.json');
const notesDir = path.join(root, 'patch-notes');
const EXAMPLE = 'Write what';

// ---------- small helpers ----------
const line = () => console.log('-'.repeat(60));
const say = (text = '') => console.log(text);
function stop(text) {
    say(); say('STOPPED: ' + text); say();
    process.exit(1);
}

let rl = null;
let closedByUs = false;
const queued = [];
let waiting = null;
// Keys pressed while nothing was being asked (Enter during a long build) must not answer the next question.
// In a real console the answer can only come after the question is shown, so lines arriving in the first
// moment after a question appears are leftovers and are thrown away.
const LIVE = Boolean(process.stdin.isTTY);
let ignoreUntil = 0;
function openInput() {
    closedByUs = false;
    rl = readline.createInterface({ input: process.stdin });
    rl.on('line', text => {
        if (LIVE && Date.now() < ignoreUntil) return;
        if (waiting) { const w = waiting; waiting = null; w(text); } else queued.push(text);
    });
    rl.on('close', () => {
        rl = null;
        if (!closedByUs && waiting) { const w = waiting; waiting = null; w(null); }
    });
}
function closeInput() {
    if (!rl) return;
    closedByUs = true;
    rl.close();
}
async function ask(question) {
    if (LIVE) { queued.length = 0; ignoreUntil = Date.now() + 400; }
    process.stdout.write(question);
    if (queued.length) { const text = queued.shift(); say(text); return text.trim(); }
    if (!rl) openInput();
    const text = await new Promise(resolve => { waiting = resolve; });
    if (text === null) stop('No answer (input closed).');
    return text.trim();
}
async function yes(question, fallback = false) {
    const answer = (await ask(`${question} ${fallback ? '(Y/n)' : '(y/N)'} `)).toLowerCase();
    if (!answer) return fallback;
    return answer === 'y' || answer === 'yes';
}

// Runs a program and returns its trimmed output, or null if it failed.
function capture(file, args) {
    try {
        const result = spawnSync(file, args, { cwd: root, encoding: 'utf8', windowsHide: true });
        if (result.error || result.status !== 0) return null;
        return String(result.stdout || '').trim();
    } catch {
        return null;
    }
}
// Like capture, but tries up to 3 times (GitHub sometimes hiccups) and keeps GitHub's error message.
async function askGitHub(gh, args) {
    let last = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            const result = spawnSync(gh, args, { cwd: root, encoding: 'utf8', windowsHide: true });
            if (!result.error && result.status === 0) return { out: String(result.stdout || '').trim() };
            last = String(result.stderr || result.stdout || (result.error && result.error.message) || '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ');
        } catch (error) {
            last = error.message;
        }
        if (attempt < 3) await new Promise(r => setTimeout(r, 2000 * attempt));
    }
    return { out: null, error: last || 'no answer' };
}
// Runs a program in this window so you can see it and answer it.
function run(file, args, options = {}) {
    closeInput();
    const result = spawnSync(file, args, { cwd: root, stdio: 'inherit', ...options });
    return !result.error && result.status === 0;
}

// ---------- GitHub CLI ----------
function findGh() {
    const tries = ['gh'];
    if (process.platform === 'win32') {
        tries.push(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'GitHub CLI', 'gh.exe'));
        if (process.env.LOCALAPPDATA) tries.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'GitHub CLI', 'gh.exe'));
    }
    return tries.find(file => capture(file, ['--version']) !== null) || null;
}

async function getGh() {
    let gh = findGh();
    if (gh) return gh;
    say('The GitHub CLI is needed to upload releases. It is free and made by GitHub.');
    if (!await yes('Install it now with winget?', true)) stop('Install it from https://cli.github.com and run publish.bat again.');
    run('winget', ['install', '--id', 'GitHub.cli', '-e', '--accept-source-agreements', '--accept-package-agreements']);
    gh = findGh();
    if (!gh) stop('The GitHub CLI did not install. Get it from https://cli.github.com, then run publish.bat again.');
    return gh;
}

const loggedIn = gh => capture(gh, ['auth', 'status', '--hostname', 'github.com']) !== null;

async function login(gh, repo, retried = false) {
    if (!loggedIn(gh)) {
        say('Log in to GitHub once. A code shows below (it is also copied for you) and your browser opens: paste the code there.');
        say(`Use the account that owns ${repo}.`);
        for (let attempt = 1; attempt <= 2 && !loggedIn(gh); attempt++) {
            if (attempt === 2) { say(); say('GitHub had a hiccup. Trying the browser login once more...'); await new Promise(r => setTimeout(r, 3000)); }
            run(gh, ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web', '--clipboard']);
        }
    }
    if (!loggedIn(gh)) {
        say(); line();
        say('The browser login is not working right now. Log in with a token instead:');
        say(' 1. In your browser, open  https://github.com/settings/personal-access-tokens/new');
        say(' 2. Token name: DropMiner publisher. Expiration: the longest it allows.');
        say(` 3. Repository access: "Only select repositories" and pick ${repo.split('/')[1]}.`);
        say(' 4. Permissions > Repository permissions > Contents: "Read and write".');
        say(' 5. Click "Generate token" and copy it (it starts with github_pat_).');
        say(' 6. Below, choose "Paste an authentication token" with the arrow keys, press Enter, paste with right-click, press Enter.');
        line();
        if (!await yes('Ready to paste the token?', true)) stop('Run publish.bat again when you want to log in.');
        run(gh, ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https']);
        if (!loggedIn(gh)) stop('GitHub login did not finish. Run publish.bat again.');
    }
    const me = await askGitHub(gh, ['api', 'user', '--jq', '.login']);
    if (!me.out) stop(`Could not reach GitHub (${me.error}). Check your internet and try again.`);
    const user = me.out;
    const access = await askGitHub(gh, ['api', `repos/${repo}`, '--jq', '.permissions.push']);
    if (access.out === null) {
        say(`GitHub said: ${access.error}`);
        if (/404|not found/i.test(access.error) && !retried) {
            say(`Your GitHub login (${user}) can't see ${repo}. This happens when you logged in with a token`);
            say('that only allows some repositories. Logging in again fixes it.');
            if (await yes('Log out and log in again now?', true)) {
                run(gh, ['auth', 'logout', '--hostname', 'github.com']);
                return login(gh, repo, true);
            }
        }
        stop(`Could not open ${repo} on GitHub.`);
    }
    const canPush = access.out;
    if (canPush !== 'true') stop(`You are logged in as ${user}, which can't publish to ${repo}. Run "gh auth logout", then publish.bat again and log in as the owner.`);
    return user;
}

// ---------- version ----------
function bumpPatch(version) {
    const [a, b, c] = version.split('.').map(n => parseInt(n, 10) || 0);
    return `${a}.${b}.${c + 1}`;
}
function setVersion(version) {
    const text = fs.readFileSync(pkgFile, 'utf8');
    const next = text.replace(/"version"\s*:\s*"[^"]*"/, `"version": "${version}"`);
    if (next === text && !text.includes(`"version": "${version}"`)) stop('Could not write the version into package.json.');
    fs.writeFileSync(pkgFile, next);
}

async function chooseVersion(current, published) {
    const fallback = !published || newer(current, published) ? current : bumpPatch(published.replace(/^v/i, ''));
    for (;;) {
        const answer = await ask(`Version to publish [${fallback}]: `);
        const version = (answer || fallback).replace(/^v/i, '');
        if (!/^\d+\.\d+\.\d+$/.test(version)) { say('Use three numbers like 2.7.1'); continue; }
        if (published && !newer(version, published)) { say(`It has to be higher than ${published.replace(/^v/i, '')}, the version people already have.`); continue; }
        return version;
    }
}

// ---------- patch note ----------
function template(version) {
    return `\u{1F6E0}\uFE0F **DropMiner ${version}**\n\n**New**\n\u2022 ${EXAMPLE} is new here\n\n**Fixed**\n\u2022 ${EXAMPLE} you fixed here\n`;
}
function readNotes(file) {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
}
function openEditor(file) {
    try {
        const child = spawn('notepad.exe', [file], { detached: true, stdio: 'ignore' });
        child.on('error', () => say(`(Open ${file} yourself to write it.)`));
        child.unref();
    } catch {
        say(`(Open ${file} yourself to write it.)`);
    }
}
async function writeNotes(version) {
    fs.mkdirSync(notesDir, { recursive: true });
    const file = path.join(notesDir, `${version}.md`);
    const fresh = !fs.existsSync(file);
    if (fresh) fs.writeFileSync(file, template(version));
    if (!fresh) {
        say('Patch note:'); line(); say(readNotes(file)); line();
    }
    if (fresh || await yes('Edit the patch note before publishing?')) {
        openEditor(file);
        say(`Notepad opened patch-notes\\${version}.md`);
        say('Write the patch note (it shows in the app and on GitHub), SAVE it, close Notepad.');
        for (;;) {
            const answer = await ask('Press Enter when saved (or type Q to cancel): ');
            if (answer.toLowerCase() === 'q') stop('Cancelled. Nothing was published.');
            const text = readNotes(file);
            if (!text) { say('The patch note is empty.'); continue; }
            if (text.includes(EXAMPLE)) { say('It still has the example lines. Replace them with what changed, then save.'); continue; }
            break;
        }
    }
    const text = readNotes(file);
    if (!text || text.includes(EXAMPLE)) stop(`Write the patch note in patch-notes\\${version}.md first.`);
    return { file, text };
}

// ---------- build ----------
// A fingerprint of everything that goes into the app, so a finished build can be reused
// when you cancel at the last question and run publish.bat again.
function appFingerprint() {
    const hash = crypto.createHash('sha256');
    const add = rel => {
        const full = path.join(root, rel);
        if (!fs.existsSync(full)) return;
        if (fs.statSync(full).isDirectory()) { for (const name of fs.readdirSync(full).sort()) add(path.join(rel, name)); return; }
        hash.update(rel.split(path.sep).join('/')); hash.update(fs.readFileSync(full));
    };
    ['main.js', 'preload.js', 'package.json', 'src', 'renderer', 'assets'].forEach(add);
    return hash.digest('hex');
}
const stampFile = path.join(root, 'dist', '.publish-build.json');

async function build(version) {
    const exe = path.join(root, 'dist', `DropMiner Setup ${version}.exe`);
    const fingerprint = appFingerprint();
    try {
        const stamp = JSON.parse(fs.readFileSync(stampFile, 'utf8'));
        if (stamp.version === version && stamp.fingerprint === fingerprint && fs.existsSync(exe) && fs.statSync(exe).size === stamp.size) {
            const minutes = Math.max(1, Math.round((Date.now() - stamp.at) / 60000));
            if (await yes(`The ${version} build from ${minutes} min ago is ready and nothing changed since. Use it?`, true)) return exe;
        }
    } catch { /* no earlier build to reuse */ }
    const started = Date.now() - 2000;
    say('Building the installer. This takes a minute or two. No need to press anything: it asks when it is done.');
    line();
    const ok = run(process.execPath, [path.join(__dirname, 'pack.js'), '--installer-only']);
    line();
    if (!ok) stop('The build failed. Copy the text above and send it to Claude.');
    if (!fs.existsSync(exe) || fs.statSync(exe).mtimeMs < started) stop(`The build finished but "dist\\DropMiner Setup ${version}.exe" was not made.`);
    try { fs.writeFileSync(stampFile, JSON.stringify({ version, fingerprint, size: fs.statSync(exe).size, at: Date.now() })); } catch { /* only a time saver */ }
    return exe;
}

// ---------- clipboard ----------
// ---------- old address ----------
// DropMiner 2.8.2 and older only know the old repo name, and only take installers from it.
// One copy of a release there moves them onto a version that knows the new address. Asked once.
async function bridgeOldAddress(gh, { repo, bridge, version, tag, exe, notesText }) {
    if (!bridge || bridge.toLowerCase() === repo.toLowerCase()) return;
    // Until the old name is used again, GitHub forwards it to the renamed repo: check it's really its own repo.
    const name = capture(gh, ['api', `repos/${bridge}`, '--jq', '.full_name']);
    const exists = name !== null && name.toLowerCase() === bridge.toLowerCase();
    if (exists && capture(gh, ['api', `repos/${bridge}/releases/latest`, '--jq', '.tag_name'])) return;
    say(); line();
    say(`People on DropMiner 2.8.2 or older still look for updates at the old address (${bridge}).`);
    say('Putting this version there once moves them to the new address for good.');
    if (!await yes('Do it now? It uploads the installer one more time.', true)) { say('Skipped. publish.bat asks again next time.'); return; }
    if (!exists) {
        if (!run(gh, ['repo', 'create', bridge, '--public', '--description', `DropMiner moved to https://github.com/${repo}`, '--homepage', `https://github.com/${repo}`])) {
            say('Could not make the old address again. Skipped: publish.bat asks again next time.');
            return;
        }
        const readme = `# DropMiner has moved\n\nDropMiner now lives at **https://github.com/${repo}**\n\nThis page only exists so older versions of DropMiner can find their way to the new one.\n`;
        capture(gh, ['api', '-X', 'PUT', `repos/${bridge}/contents/README.md`, '-f', 'message=DropMiner moved', '-f', `content=${Buffer.from(readme).toString('base64')}`]);
    }
    const tmpNotes = path.join(os.tmpdir(), `dropminer-notes-old-${version}.md`);
    fs.writeFileSync(tmpNotes, notesText + '\n');
    say(`Uploading to ${bridge}...`);
    const ok = run(gh, ['release', 'create', tag, exe, '--repo', bridge, '--title', `DropMiner ${version}`, '--notes-file', tmpNotes, '--latest']);
    try { fs.unlinkSync(tmpNotes); } catch { /* temp file, fine */ }
    say(ok ? `Done: old versions get ${version} and follow the new address from then on.` : 'That upload failed. publish.bat asks again next time.');
}

// ---------- the code on GitHub ----------
// What never goes public: downloads, builds, logs, secrets, and old leftovers.
const NEVER_PUBLIC = ['node_modules', 'dist', 'logs', '.git', '.src-backup', 'github-page', 'github-page.bat', 'scripts/github-page.js', 'probe-free.txt'];
function ignoredByGitignore() {
    const file = path.join(root, '.gitignore');
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
}
function isPrivate(rel, rules) {
    const name = rel.split('/').pop();
    if (NEVER_PUBLIC.some(p => rel === p || rel.startsWith(p + '/'))) return true;
    return rules.some(rule => {
        const r = rule.replace(/\/$/, '');
        if (r.startsWith('*.')) return name.toLowerCase().endsWith(r.slice(1).toLowerCase());
        if (r.endsWith('*')) return name.startsWith(r.slice(0, -1));
        return rel === r || rel.startsWith(r + '/') || name === r;
    });
}
function sourceFiles() {
    const rules = ignoredByGitignore(), list = [];
    const walk = (dir, rel) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const sub = rel ? `${rel}/${entry.name}` : entry.name;
            if (isPrivate(sub, rules)) continue;
            if (entry.isDirectory()) walk(path.join(dir, entry.name), sub);
            else if (entry.isFile()) list.push({ full: path.join(dir, entry.name), path: sub });
        }
    };
    walk(root, '');
    return list.sort((a, b) => a.path.localeCompare(b.path));
}
function ghJson(gh, method, endpoint, body) {
    const args = ['api', '-X', method, endpoint];
    if (body !== undefined) args.push('--input', '-');
    try {
        const result = spawnSync(gh, args, { cwd: root, encoding: 'utf8', windowsHide: true, input: body !== undefined ? JSON.stringify(body) : undefined, maxBuffer: 64 * 1024 * 1024 });
        if (result.error || result.status !== 0) return null;
        const out = String(result.stdout || '').trim();
        return out ? JSON.parse(out) : {};
    } catch {
        return null;
    }
}
// The GPL text comes straight from GitHub's own copy, so it's word for word.
function ensureLicense(gh) {
    const file = path.join(root, 'LICENSE');
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('GNU GENERAL PUBLIC LICENSE')) return;
    const body = capture(gh, ['api', 'licenses/gpl-3.0', '--jq', '.body']);
    if (!body || !body.includes('GNU GENERAL PUBLIC LICENSE')) stop('Could not get the GPL license text from GitHub. Check your internet and run publish.bat again.');
    fs.writeFileSync(file, body.replace(/\r?\n/g, '\n') + '\n');
    say('Added the GPL-3.0 license file (LICENSE).');
}
// Puts the code on GitHub as one change, so the repo matches this folder exactly. Returns the number of changed files.
function pushSource(gh, repo, version) {
    const files = sourceFiles();
    const info = ghJson(gh, 'GET', `repos/${repo}`);
    const branch = (info && info.default_branch) || 'main';
    const ref = ghJson(gh, 'GET', `repos/${repo}/git/ref/heads/${branch}`);
    if (!ref || !ref.object || !ref.object.sha) stop(`Could not read the "${branch}" branch of ${repo}.`);
    const head = ref.object.sha;
    const commit = ghJson(gh, 'GET', `repos/${repo}/git/commits/${head}`);
    if (!commit || !commit.tree) stop('Could not read the code on GitHub.');
    const current = ghJson(gh, 'GET', `repos/${repo}/git/trees/${commit.tree.sha}?recursive=1`);
    const existing = new Map(((current && current.tree) || []).filter(t => t.type === 'blob').map(t => [t.path, t.sha]));
    const tree = [];
    let changed = 0;
    for (const file of files) {
        const bytes = fs.readFileSync(file.full);
        let sha = crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
        if (existing.get(file.path) !== sha) {
            const blob = ghJson(gh, 'POST', `repos/${repo}/git/blobs`, { content: bytes.toString('base64'), encoding: 'base64' });
            if (!blob || !blob.sha) stop(`GitHub did not take ${file.path}. Check your internet and run publish.bat again.`);
            sha = blob.sha;
            changed++;
        }
        tree.push({ path: file.path, mode: '100644', type: 'blob', sha });
    }
    const removed = [...existing.keys()].filter(p => !files.some(f => f.path === p)).length;
    if (!changed && !removed) return 0;
    const newTree = ghJson(gh, 'POST', `repos/${repo}/git/trees`, { tree });
    if (!newTree || !newTree.sha) stop('GitHub did not take the code (tree).');
    const next = ghJson(gh, 'POST', `repos/${repo}/git/commits`, { message: `DropMiner ${version}`, tree: newTree.sha, parents: [head] });
    if (!next || !next.sha) stop('GitHub did not take the code (commit).');
    if (!ghJson(gh, 'PATCH', `repos/${repo}/git/refs/heads/${branch}`, { sha: next.sha })) stop('GitHub did not take the code (the repo changed at the same time?). Run publish.bat again.');
    return changed + removed;
}
// The About box on the right of the repo page.
function setAbout(gh, repo, description) {
    const about = ghJson(gh, 'PATCH', `repos/${repo}`, { description, homepage: `https://github.com/${repo}/releases/latest`, has_wiki: false, has_projects: false });
    // Topics are what GitHub search matches on, so the ways people type the name are all here.
    const topics = ghJson(gh, 'PUT', `repos/${repo}/topics`, { names: ['dropminer', 'drop-miner', 'drops-miner', 'twitch-drops', 'twitch-drops-miner', 'twitch-drop-miner', 'kick-drops', 'kick-drops-miner', 'twitch', 'kick', 'drops', 'auto-claim', 'free-games', 'giveaways', 'windows', 'electron', 'open-source'] });
    return Boolean(about && topics);
}

/** Updates README.md on GitHub to the local copy, without a new release (only when it changed). */
function pushReadme(gh, repo) {
    const file = path.join(root, 'README.md');
    if (!fs.existsSync(file)) return 'missing';
    const local = fs.readFileSync(file);
    const remote = ghJson(gh, 'GET', `repos/${repo}/contents/README.md`);
    if (remote?.content && Buffer.from(remote.content, 'base64').equals(local)) return 'same';
    const done = ghJson(gh, 'PUT', `repos/${repo}/contents/README.md`, {
        message: 'README: name, search words', content: local.toString('base64'), ...(remote?.sha ? { sha: remote.sha } : {})
    });
    return done ? 'updated' : 'failed';
}

function copyToClipboard(file) {
    if (process.platform !== 'win32') return false;
    const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Set-Clipboard -Value (Get-Content -Raw -Encoding UTF8 -LiteralPath $env:DM_NOTES)'],
        { env: { ...process.env, DM_NOTES: file }, windowsHide: true });
    return !result.error && result.status === 0;
}

// ---------- main ----------
(async () => {
    say(); say('DropMiner publisher'); line();
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    const repo = pkg.dropminer && pkg.dropminer.updateRepo;
    if (!repo) stop('"updateRepo" in package.json is empty.');

    const gh = await getGh();
    const user = await login(gh, repo);
    say(`GitHub: logged in as ${user}, publishing to ${repo}`);

    if (process.argv.includes('--repo-only')) {
        // Only the GitHub page: About box, search topics and README. No new version, nothing sent to the app.
        line();
        say(setAbout(gh, repo, pkg.description) ? 'About box and search topics updated.' : 'Could not update the About box (this login may not have admin rights).');
        const readme = pushReadme(gh, repo);
        say(readme === 'updated' ? 'README updated.' : readme === 'same' ? 'README was already up to date.' : 'Could not update the README.');
        line(); say(`Done: https://github.com/${repo}`); say('No new version was made, so the app does not update.');
        return;
    }

    // Newest release on GitHub (asked a few times: right after a login GitHub sometimes doesn't answer yet).
    const published = (await askGitHub(gh, ['api', `repos/${repo}/releases/latest`, '--jq', '.tag_name'])).out
        || (await askGitHub(gh, ['api', `repos/${repo}/releases?per_page=1`, '--jq', '.[0].tag_name // empty'])).out
        || null;
    say(`Version people have now: ${published ? published.replace(/^v/i, '') : 'none published yet'}`);
    say(`Version in package.json: ${pkg.version}`);
    line();

    let version = await chooseVersion(pkg.version, published);
    while (capture(gh, ['api', `repos/${repo}/releases/tags/v${version}`, '--jq', '.id']) !== null) {
        say(`${version} is already on GitHub.`);
        version = await chooseVersion(bumpPatch(version), `v${version}`);
    }
    const tag = `v${version}`;
    if (version !== pkg.version) { setVersion(version); say(`package.json is now version ${version}.`); }

    ensureLicense(gh);
    const notes = await writeNotes(version);
    const exe = await build(version);
    const sizeMb = (fs.statSync(exe).size / 1048576).toFixed(1);

    say(); say(`Ready to publish DropMiner ${version}`);
    say(`  Installer: dist\\${path.basename(exe)} (${sizeMb} MB)`);
    say(`  Repo:      https://github.com/${repo}`);
    say(`  Code:      ${sourceFiles().length} files go to the repo too (no logs, builds or secrets)`);
    say('  Everyone on 2.7 or newer will be offered this update.');
    if (!await yes('Publish it now? Type Y and press Enter (Enter alone cancels):')) stop('Cancelled. Nothing was published. Run publish.bat again to reuse this build without waiting.');

    // The code first, so the release tag points at exactly this code.
    say('Putting the code and the GitHub page on GitHub...');
    const changedFiles = pushSource(gh, repo, version);
    say(changedFiles ? `Code updated on GitHub (${changedFiles} file${changedFiles === 1 ? '' : 's'} changed).` : 'The code on GitHub is already up to date.');

    // gh wants a plain UTF-8 file: no BOM, normal line endings.
    const tmpNotes = path.join(os.tmpdir(), `dropminer-notes-${version}.md`);
    fs.writeFileSync(tmpNotes, notes.text + '\n');
    say(`Uploading ${sizeMb} MB to GitHub. This can take a few minutes on slow internet...`);
    let ok = false;
    for (let attempt = 1; attempt <= 3 && !ok; attempt++) {
        if (attempt > 1) {
            // Only try again if nothing half-made is on GitHub (the internet usually just dropped for a moment).
            if (capture(gh, ['api', `repos/${repo}/releases/tags/${tag}`, '--jq', '.id']) !== null) break;
            say(`The connection to GitHub dropped. Trying again in ${10 * attempt} seconds (try ${attempt} of 3)...`);
            await new Promise(r => setTimeout(r, 10000 * attempt));
        }
        ok = run(gh, ['release', 'create', tag, exe, '--repo', repo, '--title', `DropMiner ${version}`, '--notes-file', tmpNotes, '--latest']);
    }
    try { fs.unlinkSync(tmpNotes); } catch { /* temp file, fine */ }
    if (!ok) stop(`Upload failed. If a half-made "${tag}" release shows on GitHub, delete it, then run publish.bat again.`);

    const live = capture(gh, ['api', `repos/${repo}/releases/latest`, '--jq', '[.tag_name, ([.assets[].name] | join(","))] | join("|")']) || '';
    const [liveTag, assets = ''] = live.split('|');
    if (liveTag !== tag || !/setup.*\.exe/i.test(assets)) say('Warning: GitHub does not show the installer on the newest release yet. Check the release page.');

    await bridgeOldAddress(gh, { repo, bridge: pkg.dropminer && pkg.dropminer.bridgeRepo, version, tag, exe, notesText: notes.text });
    if (!setAbout(gh, repo, pkg.description)) say('Note: could not update the About box on GitHub (this login may not have admin rights). Everything else is done.');

    line();
    say(`DONE! DropMiner ${version} is live.`);
    say('People get it within a few hours, or right away with Settings > Updates > Check for updates.');
    say(`Download link for Discord: https://github.com/${repo}/releases/latest`);
    say(`Code and page: https://github.com/${repo}`);
    if (copyToClipboard(notes.file)) say('The announcement is copied: paste it in your Discord server.');
    else say(`The announcement is in patch-notes\\${version}.md: copy it from there.`);
    line();
    process.exit(0);
})().catch(error => stop(error && error.message ? error.message : String(error)));
