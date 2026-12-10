#!/usr/bin/env -S gjs -m
/**
 * Fetch the newest RHEL kernel NEVRA. Prefers cdn.redhat.com BaseOS
 * primary.xml when entitlement PEMs are present; Hydra errata is the
 * overlay (advisory URL) and fallback. Spawned from the extension so
 * Soup I/O stays off gnome-shell's main loop.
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
