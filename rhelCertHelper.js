#!/usr/bin/env -S gjs -m
/**
 * Async-friendly helper for RHEL CDN cert setup/renew/refresh/disconnect.
 * Spawned from Settings or the extension; never runs inside gnome-shell.
 *
 * Usage:
 *   gjs -m rhelCertHelper.js <extension-dir> setup|renew|refresh|disconnect
 *
 * Credentials for setup/renew:
 *   - RH_USER / RH_PASSWORD env (preferred when launched from Settings after Keyring lookup)
 *   - or Interactive prompt via the bash script
 *
 * On success writes ~/.config/release-monitor/signals/certs-updated
 * and a small certs-status.json with non-secret status.
 */
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const args = ARGV;
if (args.length < 2) {
    printerr('Usage: rhelCertHelper.js <extension-dir> setup|renew|refresh|disconnect');
    imports.system.exit(1);
}

const extensionDir = args[0];
const mode = args[1];
const allowed = ['setup', 'renew', 'refresh', 'disconnect'];
if (!allowed.includes(mode)) {
    printerr(`Unknown mode: ${mode}`);
    imports.system.exit(1);
}

const scriptPath = GLib.build_filenamev([extensionDir, 'scripts', 'export-rhel-cdn-certs.sh']);
const scriptFile = Gio.File.new_for_path(scriptPath);
if (!scriptFile.query_exists(null)) {
    printerr(`Export script not found: ${scriptPath}`);
    imports.system.exit(1);
}

function writeSignal(name, contents = '') {
    const configDir = GLib.get_user_config_dir();
    const signalDir = GLib.build_filenamev([configDir, 'release-monitor', 'signals']);
    const signalDirFile = Gio.File.new_for_path(signalDir);
    if (!signalDirFile.query_exists(null)) {
        signalDirFile.make_directory_with_parents(null);
    }
    const path = GLib.build_filenamev([signalDir, name]);
    const file = Gio.File.new_for_path(path);
    const encoder = new TextEncoder();
    file.replace_contents(encoder.encode(contents), null, false, Gio.FileCreateFlags.NONE, null);
}

function writeStatus(status, message) {
    const payload = JSON.stringify({
        status,
        message: message || '',
        updatedAt: new Date().toISOString(),
        mode,
    });
    writeSignal('certs-status.json', payload);
}

print(`rhelCertHelper: starting mode=${mode}`);

const launcher = new Gio.SubprocessLauncher({
    flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
});

// Pass through credentials if present (set by Settings after Keyring lookup).
// Do not log them.
const rhUser = GLib.getenv('RH_USER');
const rhPass = GLib.getenv('RH_PASSWORD');
if (rhUser) {
    launcher.setenv('RH_USER', rhUser, true);
}
if (rhPass) {
    launcher.setenv('RH_PASSWORD', rhPass, true);
}
// App-managed path keeps the consumer registered.
launcher.setenv('UNREGISTER_AFTER', '0', true);

let proc;
try {
    proc = launcher.spawnv(['bash', scriptPath, mode]);
} catch (e) {
    writeStatus('error', e.message);
    printerr(`Failed to spawn export script: ${e.message}`);
    imports.system.exit(1);
}

const [, stdout, stderr] = proc.communicate_utf8(null, null);
const ok = proc.get_successful();
const out = (stdout || '') + (stderr || '');
if (out.trim()) {
    print(out.trim());
}

if (!ok) {
    const msg = (stderr || stdout || 'export script failed').trim().split('\n').pop();
    writeStatus('error', msg);
    writeSignal('certs-updated', '');
    imports.system.exit(1);
}

if (mode === 'disconnect') {
    writeStatus('disconnected', 'RHEL CDN entitlement disconnected');
} else {
    writeStatus('connected', 'RHEL CDN entitlement certificates installed');
}
writeSignal('certs-updated', '');
print('rhelCertHelper: OK');
imports.system.exit(0);
