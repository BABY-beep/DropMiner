// Builds the Windows installer with electron-builder. The code inside is the same readable code that's on GitHub.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');

// Builds made by older versions of this script left a backup folder if they were interrupted: put the files back.
const backup = path.join(root, '.src-backup');
if (fs.existsSync(backup)) {
    const walk = (dir, rel = '') => {
        for (const name of fs.readdirSync(dir)) {
            const full = path.join(dir, name), sub = rel ? `${rel}/${name}` : name;
            if (fs.statSync(full).isDirectory()) walk(full, sub);
            else fs.copyFileSync(full, path.join(root, sub));
        }
    };
    walk(backup);
    fs.rmSync(backup, { recursive: true, force: true });
}

console.log('Building the installer...');
// Run electron-builder through Node directly, not the electron-builder.cmd shim:
// recent Node on Windows refuses to spawn .cmd/.bat files and throws EINVAL.
// This also avoids problems with spaces in the folder path.
const builderDir = path.dirname(require.resolve('electron-builder/package.json'));
const builderBin = require('electron-builder/package.json').bin;
const cliRelative = typeof builderBin === 'string' ? builderBin : builderBin && builderBin['electron-builder'];
if (!cliRelative) throw new Error('Could not find electron-builder. Run "npm install" again.');
// publish.bat only uploads the installer, so it skips the portable copy (half the build time).
const targets = process.argv.includes('--installer-only') ? ['nsis'] : ['nsis', 'portable'];
execFileSync(process.execPath, [path.join(builderDir, cliRelative), '--win', ...targets], { stdio: 'inherit', cwd: root });
console.log('\nDone. The installer is in "dist".');
