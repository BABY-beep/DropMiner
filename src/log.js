const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const bus = new EventEmitter();
const buffer = [];
const MAX_FILE_BYTES = 20 * 1024 * 1024; // per day; after this only warnings and errors are written
const KEEP_FILES = 7;
let dirs = [];
let day = null;
let sizes = new Map();

function init(list) {
    dirs = [];
    for (const dir of Array.isArray(list) ? list : [list]) {
        try {
            fs.mkdirSync(dir, { recursive: true });
            dirs.push(dir);
        } catch {
            // folder not writable, skip it
        }
    }
    rotate();
}

/** A new file every day (the app can run for weeks), keeping the last 7. */
function rotate() {
    day = new Date().toISOString().slice(0, 10);
    sizes = new Map();
    for (const dir of dirs) {
        try {
            const file = path.join(dir, `dropminer-${day}.log`);
            sizes.set(file, fs.existsSync(file) ? fs.statSync(file).size : 0);
            const logs = fs.readdirSync(dir).filter(name => /^dropminer-.*\.log$/.test(name)).sort();
            for (const old of logs.slice(0, Math.max(0, logs.length - KEEP_FILES))) fs.rmSync(path.join(dir, old), { force: true });
        } catch {
            // skip this folder
        }
    }
}

/** Never write login tokens or webhook secrets to the log, even inside an error message. */
function redact(text) {
    return text
        .replace(/(OAuth|Bearer)\s+[\w.%-]{8,}/gi, '$1 ***')
        .replace(/(auth-token|session_token|access_token|device_code)(["'=:\s]+)[\w.%-]{8,}/gi, '$1$2***')
        .replace(/(discord(?:app)?\.com\/api\/webhooks\/\d+\/)[\w-]+/gi, '$1***');
}

function write(level, scope, message) {
    let text;
    try {
        text = message instanceof Error ? (message.stack || message.message) : String(message);
    } catch {
        text = '[unprintable message]';
    }
    const entry = { t: Date.now(), level, scope, message: redact(text).slice(0, 4000) };
    buffer.push(entry);
    if (buffer.length > 1000) buffer.shift();
    const line = `${new Date(entry.t).toISOString()} [${level.toUpperCase()}] [${scope}] ${entry.message}\n`;
    try {
        if (level === 'error') console.error(line.trimEnd()); else console.log(line.trimEnd());
    } catch {
        // no console (installed app)
    }
    if (new Date().toISOString().slice(0, 10) !== day) rotate();
    for (const [file, size] of sizes) {
        if (size > MAX_FILE_BYTES && level !== 'warn' && level !== 'error') continue;
        sizes.set(file, size + line.length);
        fs.appendFile(file, line, () => {});
    }
    try {
        bus.emit('entry', entry);
    } catch {
        // a listener failed; the log itself must never throw
    }
}

function scoped(scope) {
    return {
        info: msg => write('info', scope, msg),
        warn: msg => write('warn', scope, msg),
        error: msg => write('error', scope, msg),
        debug: msg => write('debug', scope, msg)
    };
}

/** Log files, newest last (for "Save logs to a file"). */
function files() {
    const out = [];
    for (const dir of dirs.slice(0, 1)) {
        try {
            for (const name of fs.readdirSync(dir).filter(n => /^dropminer-.*\.log$/.test(n)).sort()) out.push(path.join(dir, name));
        } catch {
            // ignore
        }
    }
    return out;
}

module.exports = { init, scoped, bus, files, recent: () => buffer.slice(-400) };
