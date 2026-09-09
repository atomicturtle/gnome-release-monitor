imports.gi.versions.Soup = '3.0';
import Soup from 'gi://Soup';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import * as Logger from './logger.js';

// ============================================================================
// RedhatCdnAPI - Latest RHEL kernel from Hydra errata (RHSA/RHBA/RHEA)
// ============================================================================
export const RedhatCdnAPI = class {
    constructor(certPath = null, keyPath = null, caPath = null) {
        this.session = new Soup.Session();
        this.session.timeout = 60;
        this.cdnSession = new Soup.Session();
        this.cdnSession.timeout = 60;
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

    _hydraKernelSearchUrl() {
        // Same KCS search distro-tools apollo/rherrata uses. Include RHBA/RHEA,
        // not only RHSA. Do not encode '*' — Solr needs the wildcard literal.
        return (
            `${this.hydraSearchBase}?q=portal_package:kernel*` +
            '&rows=100&sort=portal_publication_date+desc&start=0' +
            '&fq=documentKind:Errata&fq=detectedProducts:rhel'
        );
    }

    async _getLatestFromHydra(major, arch = 'x86_64') {
        const url = this._hydraKernelSearchUrl();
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

        const docs = body && body.response && Array.isArray(body.response.docs)
            ? body.response.docs
            : [];
        if (docs.length === 0) {
            throw new Error('Hydra errata search returned no kernel advisories');
        }

        let best = null;
        let bestMeta = null;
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
                if (!best || this.compareEvr(evr, best) > 0) {
                    best = evr;
                    bestMeta = advisory;
                }
            }
        }

        if (!best || !bestMeta) {
            throw new Error(
                `No kernel package for RHEL ${major} ${arch} in recent Hydra errata`
            );
        }

        const tagName = `${best.version}-${best.release}`;
        const advisoryId = bestMeta.id || '';
        const htmlUrl = bestMeta.view_uri
            || (advisoryId ? `https://access.redhat.com/errata/${advisoryId}` : '');
        const kind = bestMeta.portal_advisory_type || 'Errata';
        return {
            tag_name: tagName,
            version: tagName,
            name: `RHEL ${major} kernel ${tagName}`,
            published_at: bestMeta.portal_publication_date || new Date().toISOString(),
            html_url: htmlUrl || 'https://access.redhat.com/security/security-updates/',
            body: `${advisoryId} (${kind}): kernel ${tagName} via Red Hat Hydra errata.`,
            source_method: 'hydra',
            advisory_id: advisoryId,
        };
    }

    async getLatestKernel(major, arch = 'x86_64') {
        const majorStr = String(major);
        if (!['8', '9', '10'].includes(majorStr)) {
            throw new Error(`Unsupported RHEL major version: ${major}`);
        }

        // Public Hydra JSON — no entitlement, no primary.xml. Still spawn from
        // gnome-shell via rhelCdnFetch.js so Soup I/O stays off the compositor.
        return await this._getLatestFromHydra(majorStr, arch || 'x86_64');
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
