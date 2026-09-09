#!/usr/bin/env -S gjs -m
/**
 * Smoke test for Rocky staging/rpms/kernel branch tips.
 *
 * Usage:
 *   ./test-rocky-kernels.js
 *   ./test-rocky-kernels.js r9
 *   ./test-rocky-kernels.js r8 r9-security r10
 */

imports.gi.versions.Soup = '3.0';
import GLib from 'gi://GLib';
import { RockyGitAPI, ROCKY_KERNEL_BRANCHES } from './rockyGitAPI.js';

const branches = ARGV.length > 0
    ? ARGV.filter(a => ROCKY_KERNEL_BRANCHES.includes(a))
    : [...ROCKY_KERNEL_BRANCHES];

if (branches.length === 0) {
    printerr(`Usage: test-rocky-kernels.js [${ROCKY_KERNEL_BRANCHES.join('|')}]...`);
    imports.system.exit(1);
}

const api = new RockyGitAPI();

print('Rocky staging kernel monitor — command-line test');
print('================================================');
print(`Project: staging/rpms/kernel @ git.rockylinux.org`);
print('');

let failures = 0;
for (const branch of branches) {
    const started = GLib.get_monotonic_time();
    try {
        const rel = await api.getBranchTip(branch);
        const elapsedMs = Math.round((GLib.get_monotonic_time() - started) / 1000);
        print(`rocky/${branch}`);
        print(`  version:  ${rel.tag_name}`);
        print(`  name:     ${rel.name}`);
        print(`  method:   ${rel.source_method}`);
        print(`  build:    build-kernel.sh ${api.buildTargetForBranch(branch)}`);
        print(`  published:${rel.published_at || '(n/a)'}`);
        print(`  url:      ${rel.html_url}`);
        print(`  elapsed:  ${elapsedMs} ms`);
        print('');
    } catch (e) {
        failures++;
        printerr(`rocky/${branch} FAILED: ${e.message}`);
        print('');
    }
}

if (failures > 0) {
    imports.system.exit(1);
}
print('OK');
