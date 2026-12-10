imports.gi.versions.Soup = '3.0';
import Soup from 'gi://Soup';
import GLib from 'gi://GLib';
import * as Logger from './logger.js';

// ============================================================================
// RockyGitAPI - Tip commit on Rocky staging/rpms/kernel branches
// ============================================================================
export const ROCKY_KERNEL_BRANCHES = [
    'r8',
    'r9',
    'r10',
    'r8-security',
    'r9-security',
    'r10-security',
];

export const RockyGitAPI = class {
    constructor() {
        this.session = new Soup.Session();
        this.projectPath = 'staging%2Frpms%2Fkernel';
        this.apiBase = 'https://git.rockylinux.org/api/v4';
        this.webBase = 'https://git.rockylinux.org/staging/rpms/kernel';
    }

    isValidBranch(branch) {
        return ROCKY_KERNEL_BRANCHES.includes(String(branch || ''));
    }

    buildTargetForBranch(branch) {
        const b = String(branch || '');
        if (b.endsWith('-security')) {
            return b; // r8-security -> build-kernel.sh r8-security
        }
        return `${b}-current`; // r8 -> r8-current
    }

    _parseKernelNevra(title) {
        // Examples:
        //   import kernel-4.18.0-553.146.1.el8_10
        //   import kernel-5.14.0-687.26.1.el9_8 (pv2) (patched by pv2)
        const match = (title || '').match(/\bkernel-(\d+\.\d+\.\d+-[^\s)]+)/i);
        return match ? match[1] : null;
    }

    _sendAndRead(url) {
        const message = Soup.Message.new('GET', url);
        message.request_headers.append('User-Agent', 'GNOME-Release-Monitor');
        message.request_headers.append('Accept', 'application/json');

        return new Promise((resolve, reject) => {
            this.session.send_and_read_async(
                message,
                GLib.PRIORITY_DEFAULT,
                null,
                (session, result) => {
                    try {
                        const bytes = session.send_and_read_finish(result);
                        const status = message.get_status();
                        const data = bytes ? bytes.get_data() : null;
                        resolve({status, data});
                    } catch (e) {
                        reject(new Error(`Request failed for ${url}: ${e.message}`));
                    }
                }
            );
        });
    }

    async getBranchTip(branch) {
        const branchName = String(branch || '').trim();
        if (!this.isValidBranch(branchName)) {
            throw new Error(
                `Unsupported Rocky kernel branch: ${branchName} ` +
                `(expected one of ${ROCKY_KERNEL_BRANCHES.join(', ')})`
            );
        }

        const url =
            `${this.apiBase}/projects/${this.projectPath}` +
            `/repository/branches/${encodeURIComponent(branchName)}`;
        Logger.info(`RockyGitAPI: fetching ${url}`);

        const res = await this._sendAndRead(url);
        if (res.status !== 200 || !res.data) {
            throw new Error(`Rocky GitLab API HTTP ${res.status} for branch ${branchName}`);
        }

        let payload;
        try {
            payload = JSON.parse(new TextDecoder('utf-8').decode(res.data));
        } catch (e) {
            throw new Error(`Failed to parse Rocky GitLab response: ${e.message}`);
        }

        const commit = payload.commit;
        if (!commit || !commit.id) {
            throw new Error(`No tip commit for branch ${branchName}`);
        }

        const title = (commit.title || commit.message || '').split('\n')[0].trim();
        const nevra = this._parseKernelNevra(title);
        const shortSha = commit.short_id || commit.id.slice(0, 12);
        const tagName = nevra || shortSha;
        const publishedAt = commit.committed_date || commit.created_at || new Date().toISOString();
        const htmlUrl = `${this.webBase}/-/commit/${commit.id}`;
        const buildTarget = this.buildTargetForBranch(branchName);

        return {
            tag_name: tagName,
            version: tagName,
            name: title || `rocky/${branchName} ${tagName}`,
            published_at: publishedAt,
            html_url: htmlUrl,
            body: `Rocky staging/rpms/kernel @ ${branchName} (${shortSha}).` +
                (nevra ? ` Parsed NEVRA: kernel-${nevra}.` : '') +
                ` Run: build-kernel.sh ${buildTarget}`,
            source_method: 'rocky-git',
            commit_id: commit.id,
            branch: branchName,
        };
    }
};
