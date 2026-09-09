#!/usr/bin/env -S gjs -m
/**
 * Fetches latest kernel for RHEL 8/9/10 via Red Hat Hydra errata.
 * No CDN entitlement certificates required.
 *
 * Usage:
 *   ./test-rhel-kernels.js
 *   ./test-rhel-kernels.js 9
 *   ./test-rhel-kernels.js 8 9 10
 */

imports.gi.versions.Soup = '3.0';
import GLib from 'gi://GLib';
import { RedhatCdnAPI } from './redhatCdnAPI.js';

const majors = ARGV.length > 0
    ? ARGV.filter(a => ['8', '9', '10'].includes(a))
    : ['8', '9', '10'];

if (majors.length === 0) {
    printerr('Usage: test-rhel-kernels.js [8] [9] [10]');
    imports.system.exit(1);
}

const api = new RedhatCdnAPI();

print('RHEL kernel monitor — Hydra errata test');
print('=======================================');
print('');

let failures = 0;
for (const major of majors) {
    const started = GLib.get_monotonic_time();
    try {
        const rel = await api.getLatestKernel(major);
        const elapsedMs = Math.round((GLib.get_monotonic_time() - started) / 1000);
        print(`RHEL ${major}`);
        print(`  version:  ${rel.tag_name}`);
        print(`  name:     ${rel.name}`);
        print(`  method:   ${rel.source_method}`);
        print(`  advisory: ${rel.advisory_id || '(n/a)'}`);
        print(`  published:${rel.published_at || '(n/a)'}`);
        print(`  url:      ${rel.html_url}`);
        print(`  elapsed:  ${elapsedMs} ms`);
        print('');
    } catch (e) {
        failures++;
        printerr(`RHEL ${major} FAILED: ${e.message}`);
        print('');
    }
}

if (failures > 0) {
    imports.system.exit(1);
}
print('OK');
