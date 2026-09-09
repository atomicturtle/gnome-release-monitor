#!/usr/bin/env -S gjs -m
/**
 * Fetch the newest RHEL kernel NEVRA from Red Hat Hydra errata search
 * (RHSA/RHBA/RHEA). Spawned from the extension so Soup I/O stays off
 * gnome-shell's main loop. No CDN entitlement required.
 *
 * Usage:
 *   gjs -m rhelCdnFetch.js <major> [arch]
 *
 * Prints one JSON object on stdout.
 */
imports.gi.versions.Soup = '3.0';
import GLib from 'gi://GLib';
import {RedhatCdnAPI} from './redhatCdnAPI.js';

const major = ARGV[0];
const arch = ARGV[1] || 'x86_64';
if (!major || !['8', '9', '10'].includes(String(major))) {
    printerr('Usage: rhelCdnFetch.js <8|9|10> [arch]');
    imports.system.exit(1);
}

const api = new RedhatCdnAPI(
    GLib.getenv('CERT') || '',
    GLib.getenv('KEY') || '',
    GLib.getenv('CA') || ''
);

try {
    const rel = await api.getLatestKernel(major, arch);
    print(JSON.stringify(rel));
} catch (e) {
    printerr(e.message || String(e));
    imports.system.exit(1);
}
