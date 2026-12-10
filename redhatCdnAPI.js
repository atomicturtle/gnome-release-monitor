imports.gi.versions.Soup = '3.0';
import Soup from 'gi://Soup';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import * as Logger from './logger.js';

// ============================================================================
// RedhatCdnAPI - Latest RHEL kernel NEVRA from CDN primary.xml (when
// entitled) with Hydra errata overlay/fallback (RHSA/RHBA/RHEA).
// ============================================================================
export const RedhatCdnAPI = class {
    constructor(certPath = null, keyPath = null, caPath = null) {
        this.session = new Soup.Session();
        this.session.timeout = 60;
        this.cdnSession = new Soup.Session();
        // BaseOS primary.xml.gz can exceed 100MB when the repo keeps history.
        this.cdnSession.timeout = 180;
        this.certPath = certPath;
        this.keyPath = keyPath;
        this.caPath = caPath;
        this.hydraSearchBase = 'https://access.redhat.com/hydra/rest/search/kcs';
        this._configureTls();
    }

    setCertificatePaths(certPath, keyPath, caPath) {
        this.certPath = certPath;
        this.keyPath = keyPath;
        this.caPath = caPath;
        this._configureTls();
    }

    _defaultCertsDir() {
        return GLib.build_filenamev([GLib.get_user_config_dir(), 'release-monitor', 'certs']);
    }

    _resolvePaths() {
        let certPath = (this.certPath || '').trim();
        let keyPath = (this.keyPath || '').trim();
        let caPath = (this.caPath || '').trim();
        const certsDir = this._defaultCertsDir();

        if (!caPath) {
            const defaultCa = GLib.build_filenamev([certsDir, 'redhat-uep.pem']);
            if (Gio.File.new_for_path(defaultCa).query_exists(null)) {
                caPath = defaultCa;
            }
        }

        if (!certPath || !keyPath) {
            try {
                const dir = Gio.File.new_for_path(certsDir);
                if (dir.query_exists(null)) {
                    const enumerator = dir.enumerate_children(
                        'standard::name',
                        Gio.FileQueryInfoFlags.NONE,
                        null
                    );
                    let info;
                    const keys = [];
                    while ((info = enumerator.next_file(null)) !== null) {
                        const name = info.get_name();
                        if (name.endsWith('-key.pem')) {
                            keys.push(name);
                        }
                    }
                    enumerator.close(null);
                    keys.sort();
                    if (keys.length > 0) {
                        const keyName = keys[keys.length - 1];
                        const certName = keyName.replace(/-key\.pem$/, '.pem');
                        const resolvedKey = GLib.build_filenamev([certsDir, keyName]);
                        const resolvedCert = GLib.build_filenamev([certsDir, certName]);
                        if (Gio.File.new_for_path(resolvedCert).query_exists(null)) {
                            if (!keyPath) {
                                keyPath = resolvedKey;
                            }
                            if (!certPath) {
                                certPath = resolvedCert;
                            }
                        }
                    }
                }
            } catch (e) {
                Logger.debug(`RedhatCdnAPI: auto-detect certs failed: ${e.message}`);
            }
        }

        return {certPath, keyPath, caPath};
    }

    _configureTls() {
        const {caPath} = this._resolvePaths();
        try {
            if (caPath && Gio.File.new_for_path(caPath).query_exists(null)) {
                const tlsDb = Gio.TlsFileDatabase.new(caPath);
                this.cdnSession.set_tls_database(tlsDb);
                Logger.debug(`RedhatCdnAPI: CDN session using CA database ${caPath}`);
            }
        } catch (e) {
            Logger.warn(`RedhatCdnAPI: could not set TLS CA database: ${e.message}`);
        }
    }

    _repoBase(major, arch = 'x86_64') {
        const m = String(major);
        return `https://cdn.redhat.com/content/dist/rhel${m}/${m}/${arch}/baseos/os/`;
    }

    _hasClientCerts() {
        const {certPath, keyPath} = this._resolvePaths();
        return Boolean(
            certPath &&
            keyPath &&
            Gio.File.new_for_path(certPath).query_exists(null) &&
            Gio.File.new_for_path(keyPath).query_exists(null)
        );
    }

    _applyClientCert(message) {
        const {certPath, keyPath} = this._resolvePaths();
        if (!certPath || !keyPath) {
            return;
        }
        const cert = Gio.TlsCertificate.new_from_files(certPath, keyPath);
        message.set_tls_client_certificate(cert);
        // libsoup emits this during the TLS handshake; set the cert there too so
        // the client certificate is actually offered to cdn.redhat.com.
        try {
            message.connect('request-certificate', (msg) => {
                msg.set_tls_client_certificate(cert);
            });
        } catch (e) {
            Logger.debug(`RedhatCdnAPI: request-certificate signal: ${e.message}`);
        }
    }

    _sendAndRead(url, useClientCert = false, extraHeaders = null) {
        const message = Soup.Message.new('GET', url);
        const userAgent = extraHeaders && extraHeaders['User-Agent']
            ? extraHeaders['User-Agent']
            : 'libdnf (Release Monitor; generic; Linux.x86_64)';
        const accept = extraHeaders && extraHeaders.Accept
            ? extraHeaders.Accept
            : '*/*';
        message.request_headers.append('User-Agent', userAgent);
        message.request_headers.append('Accept', accept);
        try {
            if (message.set_force_http1) {
                message.set_force_http1(true);
            }
        } catch (e) {
            // Older libsoup — HTTP version is not controllable
        }
        if (useClientCert) {
            this._applyClientCert(message);
        }

        const session = useClientCert ? this.cdnSession : this.session;

        return new Promise((resolve, reject) => {
            session.send_and_read_async(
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

    _sendStream(url, useClientCert = false, extraHeaders = null) {
        const message = Soup.Message.new('GET', url);
        const userAgent = extraHeaders && extraHeaders['User-Agent']
            ? extraHeaders['User-Agent']
            : 'libdnf (Release Monitor; generic; Linux.x86_64)';
        const accept = extraHeaders && extraHeaders.Accept
            ? extraHeaders.Accept
            : '*/*';
        message.request_headers.append('User-Agent', userAgent);
        message.request_headers.append('Accept', accept);
        try {
            if (message.set_force_http1) {
                message.set_force_http1(true);
            }
        } catch (e) {
            // Older libsoup — HTTP version is not controllable
        }
        if (useClientCert) {
            this._applyClientCert(message);
        }

        const session = useClientCert ? this.cdnSession : this.session;

        return new Promise((resolve, reject) => {
            session.send_async(
                message,
                GLib.PRIORITY_DEFAULT,
                null,
                (session, result) => {
                    try {
                        const stream = session.send_finish(result);
                        const status = message.get_status();
                        resolve({status, stream});
                    } catch (e) {
                        reject(new Error(`Request failed for ${url}: ${e.message}`));
                    }
                }
            );
        });
    }

    _bytesToString(data) {
        return new TextDecoder('utf-8').decode(data);
    }

    _parseVerRelParts(value) {
        // rpmvercmp-style: skip non-alphanumeric separators, then alternate alpha/digit runs
        const parts = [];
        let i = 0;
        const s = value || '';
        while (i < s.length) {
            while (i < s.length && !/[A-Za-z0-9]/.test(s[i])) {
                i++;
            }
            if (i >= s.length) {
                break;
            }
            if (/\d/.test(s[i])) {
                let j = i;
                while (j < s.length && /\d/.test(s[j])) {
                    j++;
                }
                parts.push({num: true, v: parseInt(s.slice(i, j), 10)});
                i = j;
            } else {
                let j = i;
                while (j < s.length && /[A-Za-z]/.test(s[j])) {
                    j++;
                }
                parts.push({num: false, v: s.slice(i, j)});
                i = j;
            }
        }
        return parts;
    }

    _compareSegment(a, b) {
        const ap = this._parseVerRelParts(a || '');
        const bp = this._parseVerRelParts(b || '');
        const len = Math.max(ap.length, bp.length);
        for (let i = 0; i < len; i++) {
            const x = ap[i] || {num: true, v: 0};
            const y = bp[i] || {num: true, v: 0};
            if (x.num !== y.num) {
                // Numeric segments beat non-numeric (rpmvercmp-ish)
                return x.num ? 1 : -1;
            }
            if (x.num) {
                if (x.v !== y.v) {
                    return x.v < y.v ? -1 : 1;
                }
            } else if (x.v !== y.v) {
                return x.v < y.v ? -1 : 1;
            }
        }
        return 0;
    }

    compareEvr(a, b) {
        if (a.epoch !== b.epoch) {
            return a.epoch < b.epoch ? -1 : 1;
        }
        const verCmp = this._compareSegment(a.version, b.version);
        if (verCmp !== 0) {
            return verCmp;
        }
        return this._compareSegment(a.release, b.release);
    }

    _majorMatchesPackage(pkg, major) {
        const m = String(major);
        // Match .el8 / .el8_ / .el9 / .el9_4 / .el10 / .el10_
        const re = new RegExp(`\\.el${m}(?:_|\\.|$)`);
        return re.test(pkg);
    }

    _normalizeHydraPackage(pkg) {
        let name = String(pkg || '').trim();
        if (name.endsWith('.rpm')) {
            name = name.slice(0, -4);
        }
        return name;
    }

    _extractKernelNvra(pkg) {
        // Hydra portal_package: kernel-5.14.0-687.44.1.el9_8.x86_64.rpm
        // Security Data:        kernel-0:5.14.0-427.138.1.el9_4.x86_64
        const match = pkg.match(
            /^kernel-(?:(\d+):)?([^-]+)-(.+)\.(x86_64|aarch64|ppc64le|s390x)$/
        );
        if (!match) {
            return null;
        }
        return {
            epoch: parseInt(match[1] || '0', 10) || 0,
            version: match[2],
            release: match[3],
            arch: match[4],
        };
    }

    _isMainKernelPackage(pkg) {
        // Main binary kernel only (not kernel-core, kernel-modules, kernel-rt, etc.)
        return /^kernel-(?:\d+:)?\d/.test(pkg) &&
            !/^kernel-(?:core|modules|devel|headers|tools|doc|debug|rt|abi|uki|64k|zfcpdump|bootwrapper|kdump)/.test(pkg);
    }

    _cdnCachePath() {
        return GLib.build_filenamev([
            GLib.get_user_config_dir(),
            'release-monitor',
            'cdn-kernel-cache.json',
        ]);
    }

    _readCdnCache() {
        try {
            const file = Gio.File.new_for_path(this._cdnCachePath());
            if (!file.query_exists(null)) {
                return {};
            }
            const [, contents] = file.load_contents(null);
            return JSON.parse(this._bytesToString(contents)) || {};
        } catch (e) {
            Logger.debug(`RedhatCdnAPI: CDN cache read failed: ${e.message}`);
            return {};
        }
    }

    _writeCdnCache(cache) {
        try {
            const dir = GLib.build_filenamev([
                GLib.get_user_config_dir(),
                'release-monitor',
            ]);
            GLib.mkdir_with_parents(dir, 0o755);
            const payload = JSON.stringify(cache, null, 2);
            Gio.File.new_for_path(this._cdnCachePath()).replace_contents(
                payload,
                null,
                false,
                Gio.FileCreateFlags.REPLACE_DESTINATION,
                null
            );
        } catch (e) {
            Logger.warn(`RedhatCdnAPI: CDN cache write failed: ${e.message}`);
        }
    }

    _parseRepomdPrimaryHref(xml) {
        const blocks = xml.matchAll(/<data\b([^>]*)>([\s\S]*?)<\/data>/g);
        for (const match of blocks) {
            const type = (match[1].match(/\btype=["']([^"']+)["']/) || [])[1];
            if (type !== 'primary') {
                continue;
            }
            const href = (match[2].match(/\bhref=["']([^"']+)["']/) || [])[1];
            if (href) {
                return href;
            }
        }
        throw new Error('repomd.xml has no primary metadata location');
    }

    _xmlAttr(attrs, name) {
        const match = String(attrs || '').match(
            new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`)
        );
        return match ? match[1] : '';
    }

    _unixToIso(unix) {
        const n = parseInt(unix, 10);
        if (!n) {
            return null;
        }
        const date = new Date(n * 1000);
        return Number.isNaN(date.getTime()) ? null : date.toISOString();
    }

    _resetPkgState(pkg) {
        pkg.name = null;
        pkg.arch = null;
        pkg.epoch = 0;
        pkg.version = null;
        pkg.release = null;
        pkg.timeFile = null;
    }

    _finishPkgState(pkg, major, arch, best) {
        if (pkg.name !== 'kernel' || pkg.arch !== arch || !pkg.version || !pkg.release) {
            this._resetPkgState(pkg);
            return best;
        }
        const nvra = `kernel-${pkg.version}-${pkg.release}.${pkg.arch}`;
        if (!this._majorMatchesPackage(nvra, major)) {
            this._resetPkgState(pkg);
            return best;
        }
        const evr = {
            epoch: pkg.epoch || 0,
            version: pkg.version,
            release: pkg.release,
            arch: pkg.arch,
        };
        if (!best || this.compareEvr(evr, best.evr) > 0) {
            best = {
                evr,
                published_at: this._unixToIso(pkg.timeFile),
            };
        }
        this._resetPkgState(pkg);
        return best;
    }

    _consumePrimaryTags(xml, pkg, best, major, arch) {
        const tagRe =
            /<\/package>|<package\b[^>]*\/?>|<name>([^<]*)<\/name>|<arch>([^<]*)<\/arch>|<version\b([^>]*)\/?>|<time\b([^>]*)\/?>/g;
        let match;
        let consumed = 0;
        while ((match = tagRe.exec(xml)) !== null) {
            consumed = tagRe.lastIndex;
            const raw = match[0];
            if (raw.startsWith('</package')) {
                best = this._finishPkgState(pkg, major, arch, best);
            } else if (raw.startsWith('<package')) {
                this._resetPkgState(pkg);
            } else if (raw.startsWith('<name')) {
                pkg.name = (match[1] || '').trim();
            } else if (raw.startsWith('<arch')) {
                pkg.arch = (match[2] || '').trim();
            } else if (raw.startsWith('<version')) {
                pkg.epoch = parseInt(this._xmlAttr(match[3], 'epoch') || '0', 10) || 0;
                pkg.version = this._xmlAttr(match[3], 'ver');
                pkg.release = this._xmlAttr(match[3], 'rel');
            } else if (raw.startsWith('<time')) {
                pkg.timeFile = this._xmlAttr(match[4], 'file')
                    || this._xmlAttr(match[4], 'build');
            }
        }
        return {best, consumed};
    }

    _scanPrimaryStream(istream, major, arch) {
        const decompressor = Gio.ZlibDecompressor.new(Gio.ZlibCompressorFormat.GZIP);
        const gz = Gio.ConverterInputStream.new(istream, decompressor);
        const decoder = new TextDecoder('utf-8');
        const chunkSize = 256 * 1024;
        const pkg = {
            name: null,
            arch: null,
            epoch: 0,
            version: null,
            release: null,
            timeFile: null,
        };
        let carry = '';
        let best = null;
        try {
            while (true) {
                const bytes = gz.read_bytes(chunkSize, null);
                if (!bytes || bytes.get_size() === 0) {
                    break;
                }
                // stream:true keeps a split UTF-8 sequence in the decoder.
                // _consumePrimaryTags reports how far the last complete tag
                // ended so a chunk split inside <name>kernel</name> stays in carry.
                const text = carry + decoder.decode(bytes.get_data(), {stream: true});
                const parsed = this._consumePrimaryTags(text, pkg, best, major, arch);
                best = parsed.best;
                carry = text.slice(parsed.consumed);
            }
            const tail = carry + decoder.decode();
            if (tail) {
                const parsed = this._consumePrimaryTags(tail, pkg, best, major, arch);
                best = parsed.best;
            }
            best = this._finishPkgState(pkg, major, arch, best);
        } finally {
            try {
                gz.close(null);
            } catch (e) {
                // ignore
            }
        }
        if (!best || !best.evr) {
            throw new Error(
                `No kernel package for RHEL ${major} ${arch} in CDN primary.xml`
            );
        }
        return best;
    }

    async _getLatestFromCdn(major, arch = 'x86_64') {
        if (!this._hasClientCerts()) {
            throw new Error('No RHEL CDN entitlement certificate configured');
        }

        const repoBase = this._repoBase(major, arch);
        const repomdUrl = `${repoBase}repodata/repomd.xml`;
        Logger.info(`RedhatCdnAPI: CDN repomd ${repomdUrl}`);
        const repomd = await this._sendAndRead(repomdUrl, true);
        if (repomd.status !== 200 || !repomd.data) {
            throw new Error(`CDN repomd.xml HTTP ${repomd.status}`);
        }

        const href = this._parseRepomdPrimaryHref(this._bytesToString(repomd.data));
        const cacheKey = `${major}:${arch}`;
        const cache = this._readCdnCache();
        const cached = cache[cacheKey];
        if (cached && cached.primaryHref === href && cached.evr && cached.published_at) {
            Logger.info(
                `RedhatCdnAPI: CDN cache hit ${cacheKey} ${cached.evr.version}-${cached.evr.release}`
            );
            return {
                evr: cached.evr,
                published_at: cached.published_at,
                primaryHref: href,
                cached: true,
            };
        }

        const primaryUrl = href.startsWith('http') ? href : `${repoBase}${href}`;
        Logger.info(`RedhatCdnAPI: CDN primary ${primaryUrl}`);
        const primary = await this._sendStream(primaryUrl, true);
        if (primary.status !== 200 || !primary.stream) {
            if (primary.stream) {
                try {
                    primary.stream.close(null);
                } catch (e) {
                    // ignore
                }
            }
            throw new Error(`CDN primary.xml.gz HTTP ${primary.status}`);
        }

        const hit = this._scanPrimaryStream(primary.stream, major, arch);
        cache[cacheKey] = {
            primaryHref: href,
            evr: hit.evr,
            published_at: hit.published_at || null,
            updatedAt: new Date().toISOString(),
        };
        this._writeCdnCache(cache);
        return {
            evr: hit.evr,
            published_at: hit.published_at || null,
            primaryHref: href,
            cached: false,
        };
    }

    _hydraKernelSearchUrl(major, start = 0) {
        // Same KCS search distro-tools apollo/rherrata uses. Include RHBA/RHEA,
        // not only RHSA. Do not encode '*' — Solr needs the wildcard literal.
        // Restrict to this major so a busy RHEL 9/10 page cannot hide RHEL 8.
        return (
            `${this.hydraSearchBase}?q=portal_package:kernel*.el${major}*` +
            `&rows=100&sort=portal_publication_date+desc&start=${start}` +
            '&fq=documentKind:Errata&fq=detectedProducts:rhel'
        );
    }

    async _fetchHydraDocs(major, start) {
        const url = this._hydraKernelSearchUrl(major, start);
        Logger.info(`RedhatCdnAPI: Hydra errata search ${url}`);
        const res = await this._sendAndRead(url, false, {
            'User-Agent':
                'Mozilla/5.0 (X11; Fedora; Linux x86_64; rv:109.0) Gecko/20100101 Firefox/114.0',
            Accept: 'application/json',
        });
        if (res.status !== 200 || !res.data) {
            throw new Error(`Hydra errata search HTTP ${res.status}`);
        }
        let body;
        try {
            body = JSON.parse(this._bytesToString(res.data));
        } catch (e) {
            throw new Error(`Failed to parse Hydra response: ${e.message}`);
        }
        return body && body.response && Array.isArray(body.response.docs)
            ? body.response.docs
            : [];
    }

    async _getLatestFromHydra(major, arch = 'x86_64') {
        const matches = [];
        // Three pages covers a major whose newest main kernel is not in the
        // first 100 kernel* advisories (kernel-rt, headers, EUS, debuginfo).
        for (let page = 0; page < 3; page++) {
            const docs = await this._fetchHydraDocs(major, page * 100);
            for (const advisory of docs) {
                const packages = advisory.portal_package || [];
                for (const raw of packages) {
                    const pkg = this._normalizeHydraPackage(raw);
                    if (!this._isMainKernelPackage(pkg)) {
                        continue;
                    }
                    if (!this._majorMatchesPackage(pkg, major)) {
                        continue;
                    }
                    const evr = this._extractKernelNvra(pkg);
                    if (!evr || evr.arch !== arch) {
                        continue;
                    }
                    matches.push({evr, advisory});
                }
            }
            if (docs.length < 100) {
                break;
            }
        }

        if (matches.length === 0) {
            throw new Error(
                `No kernel package for RHEL ${major} ${arch} in recent Hydra errata`
            );
        }

        let best = matches[0];
        for (const match of matches) {
            if (this.compareEvr(match.evr, best.evr) > 0) {
                best = match;
            }
        }
        return {evr: best.evr, advisory: best.advisory, matches};
    }

    _kernelRelease(major, evr, {
        source_method,
        published_at = null,
        html_url = null,
        advisory_id = '',
        body = null,
    } = {}) {
        const tagName = `${evr.version}-${evr.release}`;
        const advisoryId = advisory_id || '';
        return {
            tag_name: tagName,
            version: tagName,
            name: `RHEL ${major} kernel ${tagName}`,
            published_at,
            html_url: html_url || 'https://access.redhat.com/security/security-updates/',
            body: body || `kernel ${tagName} via ${source_method}.`,
            source_method,
            advisory_id: advisoryId,
        };
    }

    _releaseFromHydraAdvisory(major, evr, advisory, source_method) {
        const advisoryId = (advisory && advisory.id) || '';
        const htmlUrl = (advisory && advisory.view_uri)
            || (advisoryId ? `https://access.redhat.com/errata/${advisoryId}` : '');
        const kind = (advisory && advisory.portal_advisory_type) || 'Errata';
        const via = source_method === 'cdn'
            ? 'Red Hat CDN (Hydra errata overlay)'
            : 'Red Hat Hydra errata';
        return this._kernelRelease(major, evr, {
            source_method,
            published_at: (advisory && advisory.portal_publication_date) || null,
            html_url: htmlUrl,
            advisory_id: advisoryId,
            body: `${advisoryId} (${kind}): kernel ${evr.version}-${evr.release} via ${via}.`,
        });
    }

    async getLatestKernel(major, arch = 'x86_64') {
        const majorStr = String(major);
        if (!['8', '9', '10'].includes(majorStr)) {
            throw new Error(`Unsupported RHEL major version: ${major}`);
        }
        const archStr = arch || 'x86_64';

        // CDN NEVRA is ground truth when entitlement works. Hydra is overlay
        // (advisory URL/date) and fallback. Spawned from gnome-shell via
        // rhelCdnFetch.js so Soup I/O stays off the compositor.
        const jobs = [this._getLatestFromHydra(majorStr, archStr)];
        if (this._hasClientCerts()) {
            jobs.push(this._getLatestFromCdn(majorStr, archStr));
        }

        const settled = await Promise.allSettled(jobs);
        const hydraSettled = settled[0];
        const cdnSettled = settled.length > 1 ? settled[1] : null;

        const hydraHit = hydraSettled.status === 'fulfilled' ? hydraSettled.value : null;
        const cdnHit = cdnSettled && cdnSettled.status === 'fulfilled' ? cdnSettled.value : null;

        if (cdnSettled && cdnSettled.status === 'rejected') {
            Logger.warn(`RedhatCdnAPI: CDN kernel lookup failed: ${cdnSettled.reason.message}`);
        }
        if (hydraSettled.status === 'rejected') {
            Logger.warn(`RedhatCdnAPI: Hydra kernel lookup failed: ${hydraSettled.reason.message}`);
        }

        if (!cdnHit && !hydraHit) {
            const cdnMsg = cdnSettled && cdnSettled.status === 'rejected'
                ? cdnSettled.reason.message
                : null;
            const hydraMsg = hydraSettled.status === 'rejected'
                ? hydraSettled.reason.message
                : 'Hydra errata search failed';
            throw new Error(cdnMsg ? `${cdnMsg}; ${hydraMsg}` : hydraMsg);
        }

        const cdnAuthError = cdnSettled && cdnSettled.status === 'rejected'
            && /HTTP (401|403)\b/.test(cdnSettled.reason.message || '')
            ? cdnSettled.reason.message
            : null;

        // A successful CDN read is the installable NEVRA. A newer Hydra
        // advisory is not in the repo yet, so it must not replace it.
        // Attach Hydra metadata only when an advisory names that same EVR.
        if (cdnHit) {
            const same = hydraHit && Array.isArray(hydraHit.matches)
                ? hydraHit.matches.find(m => this.compareEvr(m.evr, cdnHit.evr) === 0)
                : null;
            if (same) {
                return this._releaseFromHydraAdvisory(
                    majorStr, cdnHit.evr, same.advisory, 'cdn'
                );
            }
            return this._kernelRelease(majorStr, cdnHit.evr, {
                source_method: 'cdn',
                published_at: cdnHit.published_at || null,
            });
        }

        const release = this._releaseFromHydraAdvisory(
            majorStr, hydraHit.evr, hydraHit.advisory, 'hydra'
        );
        if (cdnAuthError) {
            release.cdn_auth_error = cdnAuthError;
        }
        return release;
    }

    /**
     * Parse PEM notAfter via openssl (async subprocess).
     *
     * @param {string} certPath
     * @returns {Promise<Date|null>}
     */
    _parseCertNotAfter(certPath) {
        return new Promise((resolve) => {
            try {
                const proc = Gio.Subprocess.new(
                    ['openssl', 'x509', '-in', certPath, '-noout', '-enddate'],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
                );
                proc.communicate_utf8_async(null, null, (p, result) => {
                    try {
                        const [, stdout] = p.communicate_utf8_finish(result);
                        // notAfter=Jul 21 14:39:29 2027 GMT
                        const match = (stdout || '').match(/notAfter=(.+)/);
                        if (!match) {
                            resolve(null);
                            return;
                        }
                        const date = new Date(match[1].trim());
                        resolve(Number.isNaN(date.getTime()) ? null : date);
                    } catch (e) {
                        resolve(null);
                    }
                });
            } catch (e) {
                resolve(null);
            }
        });
    }

    /**
     * Certificate and CDN health probe.
     *
     * @param {object} [opts]
     * @param {boolean} [opts.liveProbe=true] - Hit BaseOS repomd.xml with client cert
     * @param {string} [opts.major='9'] - Major used for live canary
     * @param {number} [opts.warnDays=7] - Near-expiry warning window
     * @returns {Promise<{ok: boolean, status: string, message: string, notAfter: string|null, httpStatus: number|null}>}
     */
    async getCertHealth({liveProbe = true, major = '9', warnDays = 7} = {}) {
        const {certPath, keyPath, caPath} = this._resolvePaths();
        if (!certPath || !keyPath) {
            return {
                ok: false,
                status: 'missing',
                message: 'No RHEL CDN entitlement certificate configured',
                notAfter: null,
                httpStatus: null,
            };
        }
        if (!Gio.File.new_for_path(certPath).query_exists(null) ||
            !Gio.File.new_for_path(keyPath).query_exists(null)) {
            return {
                ok: false,
                status: 'missing',
                message: 'Entitlement certificate files not found',
                notAfter: null,
                httpStatus: null,
            };
        }

        try {
            Gio.TlsCertificate.new_from_files(certPath, keyPath);
        } catch (e) {
            return {
                ok: false,
                status: 'invalid',
                message: `Certificate could not be loaded: ${e.message}`,
                notAfter: null,
                httpStatus: null,
            };
        }

        const notAfter = await this._parseCertNotAfter(certPath);
        if (!notAfter) {
            return {
                ok: false,
                status: 'unreadable',
                message: 'Could not read certificate expiry (openssl x509 failed or is not installed)',
                notAfter: null,
                httpStatus: null,
            };
        }
        if (notAfter) {
            const now = Date.now();
            if (notAfter.getTime() <= now) {
                return {
                    ok: false,
                    status: 'expired',
                    message: `Entitlement certificate expired on ${notAfter.toISOString()}`,
                    notAfter: notAfter.toISOString(),
                    httpStatus: null,
                };
            }
            const warnMs = warnDays * 24 * 60 * 60 * 1000;
            if (notAfter.getTime() - now < warnMs) {
                // Near expiry still "ok" for static check; live probe may still work
                if (!liveProbe) {
                    return {
                        ok: true,
                        status: 'expiring',
                        message: `Certificate expires soon (${notAfter.toISOString()})`,
                        notAfter: notAfter.toISOString(),
                        httpStatus: null,
                    };
                }
            }
        }

        if (!liveProbe) {
            return {
                ok: true,
                status: 'ok',
                message: 'Certificate files present',
                notAfter: notAfter ? notAfter.toISOString() : null,
                httpStatus: null,
            };
        }

        try {
            if (caPath) {
                this._configureTls();
            }
            const url = `${this._repoBase(major)}repodata/repomd.xml`;
            const res = await this._sendAndRead(url, true);
            if (res.status === 200) {
                return {
                    ok: true,
                    status: notAfter && (notAfter.getTime() - Date.now() < warnDays * 86400000)
                        ? 'expiring'
                        : 'ok',
                    message: notAfter && (notAfter.getTime() - Date.now() < warnDays * 86400000)
                        ? `CDN OK; certificate expires soon (${notAfter.toISOString()})`
                        : 'CDN entitlement OK',
                    notAfter: notAfter ? notAfter.toISOString() : null,
                    httpStatus: 200,
                };
            }
            if (res.status === 401 || res.status === 403) {
                return {
                    ok: false,
                    status: 'cdn_auth',
                    message: `CDN rejected entitlement (HTTP ${res.status}). Consumer may be deleted — Connect / Renew in Settings.`,
                    notAfter: notAfter ? notAfter.toISOString() : null,
                    httpStatus: res.status,
                };
            }
            return {
                ok: false,
                status: 'cdn_error',
                message: `CDN probe HTTP ${res.status}`,
                notAfter: notAfter ? notAfter.toISOString() : null,
                httpStatus: res.status,
            };
        } catch (e) {
            return {
                ok: false,
                status: 'network',
                message: `CDN probe failed: ${e.message}`,
                notAfter: notAfter ? notAfter.toISOString() : null,
                httpStatus: null,
            };
        }
    }
};
