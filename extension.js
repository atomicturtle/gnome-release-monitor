import Gio from "gi://Gio";
import GLib from "gi://GLib";
import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import * as MessageTray from "resource:///org/gnome/shell/ui/messageTray.js";
import { ConfigManager } from "./configManager.js";
import { GitHubAPI } from "./githubAPI.js";
import { ReleaseMonitoringAPI } from "./releaseMonitoringAPI.js";
import { RedhatCdnAPI } from "./redhatCdnAPI.js";
import { RockyGitAPI } from "./rockyGitAPI.js";
import { ReleaseMonitorIndicator } from "./indicator.js";
import * as RhelCredentials from "./rhelCredentials.js";
import * as Logger from "./logger.js";

// ============================================================================
// Extension class
// ============================================================================
export default class ReleaseMonitorExtension extends Extension {
    constructor(metadata) {
        super(metadata);
        this.metadata = metadata; // Store metadata for access in indicator
        this.configManager = null;
        this.githubAPI = null;
        this.releaseMonitoringAPI = null;
        this.redhatCdnAPI = null;
        this.rockyGitAPI = null;
        this.indicator = null;
        this.checkInterval = null;
        this.settings = null;
        this._settingsChangedId = null;
        this._wasInStatusArea = false; // Track if indicator was ever added via addToStatusArea
        this._signalMonitor = null; // GFileMonitor for signal directory
        this._settingsWindowProcessId = null; // Track settings window process
        this._prefsProcessId = null; // Track preferences window process (gnome-extensions prefs)
        this._reloadInProgress = false;
        this._rhelRenewProc = null;
        this._rhelRenewInProgress = false;
        this._sessionGen = 0;
        this._lastRhelRenewAttempt = 0;
        this._lastRhelRenewNotify = 0;
        this._checkInProgress = false;
        this._rhelFetchProc = null;
    }

    enable() {
        try {
            Logger.info("Enabling ReleaseMonitorExtension");

            this.configManager = new ConfigManager();
            this.githubAPI = new GitHubAPI();
            
            // Get API token from settings
            let apiToken = null;
            try {
                apiToken = this.getSettings().get_string('release-monitoring-api-token') || null;
            } catch (e) {
                Logger.warn(`Could not read release-monitoring-api-token: ${e.message}`);
            }
            this.releaseMonitoringAPI = new ReleaseMonitoringAPI(apiToken);
            this.settings = this.getSettings();
            this.redhatCdnAPI = new RedhatCdnAPI(
                this._getRhelCdnSetting('rhel-cdn-cert-path'),
                this._getRhelCdnSetting('rhel-cdn-key-path'),
                this._getRhelCdnSetting('rhel-cdn-ca-path')
            );
            this.rockyGitAPI = new RockyGitAPI();
            
            // Defer indicator creation to avoid blocking
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                try {
                    this.indicator = new ReleaseMonitorIndicator();
                    this.indicator._setExtension(this);
                    
                    // Add indicator to panel based on position setting
                    this._addIndicatorToPanel();
                    
                    // Watch for settings changes
                    this._settingsChangedId = this.settings.connect('changed::icon-position', () => {
                        this._moveIndicator();
                    });
                } catch (e) {
                    Logger.error("Error creating indicator", e);
                }
                return false; // Don't repeat
            });
            
            // Drop stale IPC signals left from a previous session before watching
            this._clearStaleSignalFiles();

            // Watch for signals from other processes (reload, settings, etc.)
            this._startSignalMonitor();
            
            // Start check interval based on settings
            this._restartCheckInterval();
            
            // Initial check after 5 seconds
            GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
                this.checkForUpdates();
                return false; // Don't repeat
            });
        } catch (e) {
            Logger.error("Error in enable()", e);
        }
    }

    _addIndicatorToPanel() {
        let position = 'right'; // Default
        try {
            position = this.settings.get_string('icon-position') || 'right';
        } catch (e) {
            Logger.warn(`Could not read icon-position setting: ${e.message}, using default 'right'`);
        }
        
        // Remove from any existing position first
        const currentParent = this.indicator.get_parent();
        if (currentParent) {
            currentParent.remove_child(this.indicator);
        }
        
        // If moving to/from status area, we need to remove it from status area tracking
        // Check if it's currently registered in status area
        // Note: statusArea._indicators is a private API - check existence before use
        try {
            if (Main.panel.statusArea && Main.panel.statusArea._indicators) {
                // Try to remove from status area's internal tracking if it exists
                try {
                    const indicators = Main.panel.statusArea._indicators;
                    if (indicators.get_children().includes(this.indicator)) {
                        indicators.remove_child(this.indicator);
                    }
                } catch (e) {
                    // Ignore - might not be in status area or API changed
                    Logger.debug(`Could not remove from status area indicators: ${e.message}`);
                }
            }
        } catch (e) {
            // Ignore - statusArea or _indicators might not exist
            Logger.debug(`Status area API not available: ${e.message}`);
        }
        
        // Add to the appropriate panel area
        // Note: _leftBox and _centerBox are private APIs and may not be available in all GNOME versions
        // Check for API availability before using
        try {
            if (position === 'left') {
                if (Main.panel._leftBox) {
                    Main.panel._leftBox.insert_child_at_index(this.indicator, -1);
                    Logger.info('Added indicator to left panel');
                    return;
                } else {
                    Logger.info('Left panel API (_leftBox) not available, falling back to right');
                }
            } else if (position === 'center') {
                if (Main.panel._centerBox) {
                    Main.panel._centerBox.insert_child_at_index(this.indicator, -1);
                    Logger.info('Added indicator to center panel');
                    return;
                } else {
                    Logger.info('Center panel API (_centerBox) not available, falling back to right');
                }
            }
        } catch (e) {
            Logger.warn(`Could not add indicator to ${position} panel: ${e.message}, falling back to right`);
        }
        
        // Default to right (status area)
        // Insert just before system controls (power, settings, etc.) instead of at the end
        try {
            // Try different approaches to add to status area
            if (Main.panel.statusArea) {
                // Check if statusArea has _rightBox (most common structure)
                // Note: _rightBox is a private API - check existence before use
                try {
                    if (Main.panel.statusArea._rightBox) {
                        const container = Main.panel.statusArea._rightBox;
                        const children = container.get_children();
                        // Find system indicators (usually at the end) and insert before them
                        // System indicators are typically the last few items
                        // Insert at position that's before the system controls
                        const insertIndex = Math.max(0, children.length - 3); // Insert before last 3 items (system controls)
                        container.insert_child_at_index(this.indicator, insertIndex);
                        Logger.info(`Added indicator to right panel (status area) via _rightBox at index ${insertIndex}`);
                        return;
                    }
                } catch (e) {
                    Logger.debug(`_rightBox API not available: ${e.message}`);
                }
                
                // Check for _indicators container
                // Note: _indicators is a private API - check existence before use
                try {
                    if (Main.panel.statusArea._indicators) {
                        const container = Main.panel.statusArea._indicators;
                        const children = container.get_children();
                        const insertIndex = Math.max(0, children.length - 3); // Insert before last 3 items
                        container.insert_child_at_index(this.indicator, insertIndex);
                        Logger.info(`Added indicator to right panel (status area) via _indicators at index ${insertIndex}`);
                        return;
                    }
                } catch (e) {
                    Logger.debug(`_indicators API not available: ${e.message}`);
                }
                // Check if statusArea itself is a container
                if (typeof Main.panel.statusArea.insert_child_at_index === 'function') {
                    const container = Main.panel.statusArea;
                    const children = container.get_children();
                    const insertIndex = Math.max(0, children.length - 3); // Insert before last 3 items
                    container.insert_child_at_index(this.indicator, insertIndex);
                    Logger.info(`Added indicator to right panel (status area) at index ${insertIndex}`);
                    return;
                }
                // Check if statusArea has add_child or append methods
                if (typeof Main.panel.statusArea.add_child === 'function') {
                    // For add_child, we need to find where to insert
                    // Try to find system controls and insert before them
                        const container = Main.panel.statusArea;
                    const children = container.get_children();
                    // Find a good insertion point (before system controls)
                    // System controls are usually added last, so insert before the last few
                    if (children.length > 0) {
                        // Remove all children temporarily to find insertion point
                        // Actually, better to just add and then reorder
                        container.add_child(this.indicator);
                        // Move to before system controls
                        const targetIndex = Math.max(0, children.length - 2);
                        container.set_child_at_index(this.indicator, targetIndex);
                        Logger.info(`Added indicator to right panel (status area) via add_child at index ${targetIndex}`);
                    } else {
                        container.add_child(this.indicator);
                        Logger.info('Added indicator to right panel (status area) via add_child');
                    }
                    return;
                }
            }
            
            // If statusArea methods don't work, try panel's _rightBox directly
            // Note: _rightBox is a private API - check existence before use
            try {
                if (Main.panel._rightBox) {
                    const container = Main.panel._rightBox;
                    const children = container.get_children();
                    const insertIndex = Math.max(0, children.length - 3); // Insert before last 3 items
                    container.insert_child_at_index(this.indicator, insertIndex);
                    Logger.info(`Added indicator to right panel via panel._rightBox at index ${insertIndex}`);
                    return;
                }
            } catch (e) {
                Logger.debug(`panel._rightBox API not available: ${e.message}`);
            }
            
            // Last resort: use addToStatusArea (public API - should always work)
            // Only use this if the indicator was never added before
            if (!this._wasInStatusArea) {
                try {
                    Main.panel.addToStatusArea('release-monitor', this.indicator);
                    this._wasInStatusArea = true;
                    // Try to move it to before system controls (using private API if available)
                    try {
                        if (Main.panel.statusArea && Main.panel.statusArea._rightBox) {
                            const container = Main.panel.statusArea._rightBox;
                            const children = container.get_children();
                            const currentIndex = children.indexOf(this.indicator);
                            if (currentIndex >= 0) {
                                const targetIndex = Math.max(0, children.length - 4); // Before system controls
                                if (currentIndex !== targetIndex) {
                                    container.set_child_at_index(this.indicator, targetIndex);
                                    Logger.info(`Moved indicator from index ${currentIndex} to ${targetIndex}`);
                                }
                            }
                        }
                    } catch (e) {
                        // Ignore - reordering is optional, indicator is already added
                        Logger.debug(`Could not reorder indicator: ${e.message}`);
                    }
                    Logger.info('Added indicator to right panel (status area) via addToStatusArea (public API)');
                    return;
                } catch (e) {
                    Logger.error(`Failed to add indicator via addToStatusArea: ${e.message}`);
                }
            } else {
                Logger.error('Cannot use addToStatusArea - indicator already registered. Status area structure not accessible.');
            }
        } catch (e) {
            Logger.error(`Failed to add indicator to status area: ${e.message}`);
            // Final fallback: try addToStatusArea even if _wasInStatusArea is true
            // This might work if the indicator was removed from status area
            try {
                Main.panel.addToStatusArea('release-monitor', this.indicator);
                this._wasInStatusArea = true;
                Logger.info('Added indicator to right panel (status area) via addToStatusArea (fallback)');
            } catch (e2) {
                Logger.error(`Final fallback failed: ${e2.message}`);
            }
        }
    }
    
    _moveIndicator() {
        if (!this.indicator) {
            return;
        }
        
        // Remove from current position
        if (this.indicator.get_parent()) {
            this.indicator.get_parent().remove_child(this.indicator);
        }
        
        // Add to new position
        this._addIndicatorToPanel();
    }

    _clearStaleSignalFiles() {
        try {
            this.configManager._ensureSignalDir();
            for (const name of ['reload', 'open-settings', 'update-settings', 'certs-updated']) {
                const signalFile = this.configManager.getSignalFile(name);
                if (signalFile.query_exists(null)) {
                    try {
                        signalFile.delete(null);
                        Logger.debug(`Cleared stale signal file: ${name}`);
                    } catch (e) {
                        Logger.warn(`Could not clear stale signal ${name}: ${e.message}`);
                    }
                }
            }
        } catch (e) {
            Logger.warn(`_clearStaleSignalFiles: ${e.message}`);
        }
    }

    _startSignalMonitor() {
        // Get signal directory from config manager
        const signalsDir = this.configManager._getSignalDirectory();
        
        // Ensure directory exists
        this.configManager._ensureSignalDir();
        
        // Monitor directory for file creation events
        try {
            const monitor = signalsDir.monitor_directory(
                Gio.FileMonitorFlags.WATCH_MOVES,
                null
            );
            
            monitor.connect('changed', (monitor, file, otherFile, eventType) => {
                try {
                    // Handle create and content-change so `touch reload` works when file already exists
                    // Ignore CHANGED (fires per-write on some backends and can storm).
                    if (eventType === Gio.FileMonitorEvent.CREATED ||
                        eventType === Gio.FileMonitorEvent.CHANGES_DONE_HINT) {
                        const basename = file.get_basename();
                        
                        if (basename === 'reload') {
                            this._handleReloadSignal(file);
                        } else if (basename === 'open-settings') {
                            this._handleOpenSettingsSignal(file);
                        } else if (basename === 'update-settings') {
                            this._handleUpdateSettingsSignal(file);
                        } else if (basename === 'certs-updated') {
                            this._handleCertsUpdatedSignal(file);
                        }
                    }
                } catch (e) {
                    Logger.warn(`Error handling signal event: ${e.message}`);
                }
            });
            
            this._signalMonitor = monitor;
            Logger.debug('Signal monitor started');
        } catch (e) {
            Logger.error('Failed to start signal monitor', e);
        }
    }

    _handleReloadSignal(signalFile) {
        try {
            if (this._reloadInProgress) {
                return;
            }
            this._reloadInProgress = true;
            Logger.debug('Reload signal detected, checking for updates...');
            // Reload config first to get any newly added projects
            this.configManager.load();
            this.checkForUpdates().finally(() => {
                this._reloadInProgress = false;
            });
            // Delete the signal file
            try {
                signalFile.delete(null);
            } catch (e) {
                Logger.warn(`Could not delete reload signal file: ${e.message}`);
            }
        } catch (e) {
            this._reloadInProgress = false;
            Logger.warn(`Error handling reload signal: ${e.message}`);
        }
    }

    _handleOpenSettingsSignal(signalFile) {
        try {
            Logger.info('Settings signal detected, opening settings window...');
            this._openSettingsWindow();
            // Delete the signal file
            try {
                signalFile.delete(null);
            } catch (e) {
                Logger.warn(`Could not delete settings signal file: ${e.message}`);
            }
        } catch (e) {
            Logger.warn(`Error handling open settings signal: ${e.message}`);
        }
    }

    _handleUpdateSettingsSignal(signalFile) {
        try {
            Logger.debug('Settings update signal detected, reading settings...');
            this._applySettingsUpdate();
            // Delete the signal file
            try {
                signalFile.delete(null);
            } catch (e) {
                Logger.warn(`Could not delete settings update signal file: ${e.message}`);
            }
        } catch (e) {
            Logger.warn(`Error handling settings update signal: ${e.message}`);
        }
    }

    _handleCertsUpdatedSignal(signalFile) {
        try {
            Logger.info('certs-updated signal detected; refreshing CDN paths and rechecking...');
            this._readCertsStatusFile();
            if (this.redhatCdnAPI) {
                this.redhatCdnAPI.setCertificatePaths(
                    this._getRhelCdnSetting('rhel-cdn-cert-path'),
                    this._getRhelCdnSetting('rhel-cdn-key-path'),
                    this._getRhelCdnSetting('rhel-cdn-ca-path')
                );
            }
            this.configManager.load();
            this.checkForUpdates().catch((e) => {
                Logger.warn(`certs-updated recheck failed: ${e.message}`);
            });
            try {
                signalFile.delete(null);
            } catch (e) {
                Logger.warn(`Could not delete certs-updated signal: ${e.message}`);
            }
        } catch (e) {
            Logger.warn(`Error handling certs-updated signal: ${e.message}`);
        }
    }

    _readCertsStatusFile() {
        try {
            const statusFile = this.configManager.getSignalFile('certs-status.json');
            if (!statusFile.query_exists(null)) {
                return;
            }
            const [success, contents] = statusFile.load_contents(null);
            if (!success) {
                return;
            }
            const decoder = new TextDecoder('utf-8');
            const data = JSON.parse(decoder.decode(contents));
            if (data && data.status) {
                try {
                    this.settings.set_string('rhel-cdn-status', String(data.status));
                } catch (e) {
                    Logger.debug(`Could not set rhel-cdn-status: ${e.message}`);
                }
            }
        } catch (e) {
            Logger.debug(`_readCertsStatusFile: ${e.message}`);
        }
    }

    _getRhelCdnSetting(key) {
        try {
            return this.settings.get_string(key) || '';
        } catch (e) {
            Logger.warn(`Could not read ${key}: ${e.message}`);
            return '';
        }
    }

    _getRhelAutoRenew() {
        try {
            return this.settings.get_boolean('rhel-cdn-auto-renew');
        } catch (e) {
            return true;
        }
    }

    /**
     * Spawn rhelCertHelper.js for refresh/renew. Cancels prior helper if any.
     *
     * @param {string} mode - setup|renew|refresh|disconnect
     * @returns {Promise<boolean>}
     */
    async _spawnRhelCertHelper(mode) {
        if (this._rhelRenewInProgress) {
            return false;
        }

        const helperPath = GLib.build_filenamev([this.path, 'rhelCertHelper.js']);
        if (!Gio.File.new_for_path(helperPath).query_exists(null)) {
            Logger.warn(`rhelCertHelper.js not found at ${helperPath}`);
            return false;
        }
        if (!RhelCredentials.podmanAvailable()) {
            Logger.warn('Podman not available for RHEL cert renew');
            return false;
        }

        let creds = null;
        if (mode === 'setup' || mode === 'renew') {
            creds = await RhelCredentials.lookupAsync();
            if (!creds) {
                return false;
            }
        }

        const sessionGen = this._sessionGen;
        this._rhelRenewInProgress = true;
        return new Promise((resolve) => {
            try {
                const launcher = new Gio.SubprocessLauncher({
                    flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
                });
                if (creds) {
                    launcher.setenv('RH_USER', creds.username, true);
                    launcher.setenv('RH_PASSWORD', creds.password, true);
                }
                launcher.setenv('UNREGISTER_AFTER', '0', true);
                const effectiveMode = mode === 'renew' ? 'renew' : mode;
                const proc = launcher.spawnv([
                    'gjs', '-m', helperPath, this.path, effectiveMode,
                ]);
                this._rhelRenewProc = proc;
                // Drain both pipes. wait_async alone deadlocks once the
                // helper fills the 64KiB pipe buffer.
                proc.communicate_utf8_async(null, null, (p, result) => {
                    if (this._rhelRenewProc === p) {
                        this._rhelRenewProc = null;
                    }
                    if (sessionGen !== this._sessionGen) {
                        resolve(false);
                        return;
                    }
                    this._rhelRenewInProgress = false;
                    try {
                        const [, stdout, stderr] = p.communicate_utf8_finish(result);
                        const ok = p.get_successful();
                        let detail = ((stderr || '') + '\n' + (stdout || '')).trim();
                        if (creds && creds.password && detail.includes(creds.password)) {
                            detail = detail.split(creds.password).join('[redacted]');
                        }
                        const last = detail.split('\n').filter(Boolean).pop() || '';
                        Logger.info(`_spawnRhelCertHelper mode=${effectiveMode} exit=${p.get_exit_status()} ${last}`);
                        if (ok) {
                            this._readCertsStatusFile();
                            if (this.redhatCdnAPI) {
                                this.redhatCdnAPI.setCertificatePaths(
                                    this._getRhelCdnSetting('rhel-cdn-cert-path'),
                                    this._getRhelCdnSetting('rhel-cdn-key-path'),
                                    this._getRhelCdnSetting('rhel-cdn-ca-path')
                                );
                            }
                        }
                        resolve(ok);
                    } catch (e) {
                        Logger.warn(`_spawnRhelCertHelper wait failed: ${e.message}`);
                        resolve(false);
                    }
                });
            } catch (e) {
                this._rhelRenewInProgress = false;
                this._rhelRenewProc = null;
                Logger.warn(`_spawnRhelCertHelper spawn failed: ${e.message}`);
                resolve(false);
            }
        });
    }

    /**
     * Fetch latest RHEL kernel via a helper process so Hydra I/O stays
     * off gnome-shell's main loop.
     *
     * @param {string} major
     * @param {string} [arch]
     * @returns {Promise<object>}
     */
    _spawnRhelCdnFetch(major, arch = 'x86_64') {
        const helperPath = GLib.build_filenamev([this.path, 'rhelCdnFetch.js']);
        if (!Gio.File.new_for_path(helperPath).query_exists(null)) {
            return Promise.reject(new Error(`rhelCdnFetch.js not found at ${helperPath}`));
        }

        const {certPath, keyPath, caPath} = this.redhatCdnAPI
            ? this.redhatCdnAPI._resolvePaths()
            : {certPath: '', keyPath: '', caPath: ''};

        const sessionGen = this._sessionGen;
        return new Promise((resolve, reject) => {
            try {
                const launcher = new Gio.SubprocessLauncher({
                    flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
                });
                if (certPath) {
                    launcher.setenv('CERT', certPath, true);
                }
                if (keyPath) {
                    launcher.setenv('KEY', keyPath, true);
                }
                if (caPath) {
                    launcher.setenv('CA', caPath, true);
                }
                const proc = launcher.spawnv([
                    'gjs', '-m', helperPath, String(major), arch || 'x86_64',
                ]);
                this._rhelFetchProc = proc;
                proc.communicate_utf8_async(null, null, (p, result) => {
                    if (this._rhelFetchProc === p) {
                        this._rhelFetchProc = null;
                    }
                    if (sessionGen !== this._sessionGen) {
                        reject(new Error('Extension disabled'));
                        return;
                    }
                    try {
                        const [, stdout, stderr] = p.communicate_utf8_finish(result);
                        if (!p.get_successful()) {
                            const msg = (stderr || stdout || 'RHEL kernel fetch failed').trim().split('\n').pop();
                            reject(new Error(msg));
                            return;
                        }
                        const text = (stdout || '').trim();
                        if (!text) {
                            reject(new Error('RHEL kernel fetch returned empty output'));
                            return;
                        }
                        resolve(JSON.parse(text));
                    } catch (e) {
                        reject(e);
                    }
                });
            } catch (e) {
                this._rhelFetchProc = null;
                reject(e);
            }
        });
    }

    async _maybeRenewRhelEntitlement(reason) {
        const sessionGen = this._sessionGen;
        const now = GLib.get_monotonic_time();
        // Debounce full renew cycles (refresh+renew) to at most once per 10 minutes
        if (now - this._lastRhelRenewAttempt < 10 * 60 * 1000 * 1000) {
            Logger.info(`_maybeRenewRhelEntitlement: debounced (${reason})`);
            return;
        }

        if (this._getRhelCdnSetting('rhel-cdn-status') === 'disconnected') {
            Logger.info(`_maybeRenewRhelEntitlement: skipped, entitlement disconnected (${reason})`);
            return;
        }

        if (!this._getRhelAutoRenew()) {
            this._notifyRhelRenewNeeded(reason);
            return;
        }
        const creds = await RhelCredentials.lookupAsync();
        if (sessionGen !== this._sessionGen) {
            return;
        }
        if (!creds) {
            this._notifyRhelRenewNeeded(reason);
            return;
        }

        this._lastRhelRenewAttempt = now;
        Logger.info(`Attempting RHEL CDN auto-renew (${reason})`);
        // Try refresh first (no password needed if container still registered)
        let ok = await this._spawnRhelCertHelper('refresh');
        if (sessionGen !== this._sessionGen) {
            return;
        }
        if (!ok) {
            this._readCertsStatusFile();
            if (this._getRhelCdnSetting('rhel-cdn-status') === 'disconnected') {
                Logger.info('_maybeRenewRhelEntitlement: disconnect won the race, not re-registering');
                return;
            }
            if (!(await RhelCredentials.lookupAsync())) {
                return;
            }
            if (sessionGen !== this._sessionGen) {
                return;
            }
            ok = await this._spawnRhelCertHelper('renew');
        }
        if (sessionGen !== this._sessionGen) {
            return;
        }
        if (ok) {
            try {
                this.settings.set_string('rhel-cdn-status', 'connected');
            } catch (e) {
                // ignore
            }
            Main.notify('Release Monitor', 'RHEL CDN entitlement renewed');
        } else {
            this._notifyRhelRenewNeeded(reason);
        }
    }

    _notifyRhelRenewNeeded(reason) {
        const now = GLib.get_monotonic_time();
        // At most one notification per hour
        if (now - this._lastRhelRenewNotify < 60 * 60 * 1000 * 1000) {
            return;
        }
        this._lastRhelRenewNotify = now;
        try {
            this.settings.set_string('rhel-cdn-status', 'error');
        } catch (e) {
            // ignore
        }
        Main.notify(
            'Release Monitor',
            `RHEL CDN needs attention (${reason}). Open Settings → Connect / Renew.`
        );
    }

    _openSettingsWindow() {
        // Check if settings window is already open
        if (this._settingsWindowProcessId) {
            // Check if the process is still running
            // Note: /proc is Linux-specific, but GNOME Shell extensions only run on Linux
            const procPath = `/proc/${this._settingsWindowProcessId}`;
            const procFile = Gio.File.new_for_path(procPath);
            if (procFile.query_exists(null)) {
                Logger.info('_openSettingsWindow: Settings window already open, skipping');
                return;
            } else {
                // Process doesn't exist, clear the ID and continue
                Logger.info('_openSettingsWindow: Previous settings window process no longer exists, clearing ID');
                this._settingsWindowProcessId = null;
            }
        }
        
        // Get the extension directory path
        const extensionDir = this.path;
        const settingsWindowScript = GLib.build_filenamev([extensionDir, 'settings-window.js']);
        
        // Launch the settings window script
        try {
            const scriptFile = Gio.File.new_for_path(settingsWindowScript);
            if (!scriptFile.query_exists(null)) {
                throw new Error(`Settings window script not found: ${settingsWindowScript}`);
            }
            
            // Get current settings to pass to the window
            const currentInterval = this.settings.get_int('refresh-interval');
            let currentPosition = 'right';
            try {
                currentPosition = this.settings.get_string('icon-position') || 'right';
            } catch (e) {
                Logger.warn(`Could not read icon-position: ${e.message}`);
            }
            
            let currentApiToken = '';
            try {
                currentApiToken = this.settings.get_string('release-monitoring-api-token') || '';
            } catch (e) {
                Logger.warn(`Could not read release-monitoring-api-token: ${e.message}`);
            }

            const certPath = this._getRhelCdnSetting('rhel-cdn-cert-path');
            const keyPath = this._getRhelCdnSetting('rhel-cdn-key-path');
            const caPath = this._getRhelCdnSetting('rhel-cdn-ca-path');
            const autoRenew = this._getRhelAutoRenew() ? '1' : '0';
            let cdnStatus = '';
            try {
                cdnStatus = this.settings.get_string('rhel-cdn-status') || '';
            } catch (e) {
                cdnStatus = '';
            }
            
            Logger.info(`_openSettingsWindow: Launching ${settingsWindowScript} with interval=${currentInterval}, position=${currentPosition}, apiToken=${currentApiToken ? '***' : '(empty)'}`);
            
            const [success, pid] = GLib.spawn_async(
                null,
                [
                    'gjs', '-m', settingsWindowScript, extensionDir,
                    this.metadata.version || '1',
                    currentInterval.toString(),
                    currentPosition,
                    currentApiToken,
                    certPath,
                    keyPath,
                    caPath,
                    autoRenew,
                    cdnStatus
                ],
                null,
                GLib.SpawnFlags.SEARCH_PATH | GLib.SpawnFlags.DO_NOT_REAP_CHILD,
                null
            );
            
            if (!success) {
                throw new Error('Failed to launch settings window script');
            }
            
            // Track the process ID to prevent multiple windows
            this._settingsWindowProcessId = pid;
            Logger.info(`_openSettingsWindow: Process launched with PID ${pid}`);
            
            // Monitor process to clear the ID when it exits
            GLib.child_watch_add(GLib.PRIORITY_DEFAULT, pid, (pid, status) => {
                Logger.info(`_openSettingsWindow: Process ${pid} exited with status ${status}`);
                this._settingsWindowProcessId = null;
                GLib.spawn_close_pid(pid);
                return GLib.SOURCE_REMOVE;
            });
        } catch (e) {
            Logger.error("Error launching settings window", e);
            Main.notify('Error', `Failed to open settings window: ${e.message}`);
        }
    }
    
    
    _applySettingsUpdate() {
        // Read settings from JSON file in signals directory
        const settingsFile = this.configManager.getSignalFile('settings-update.json');
        try {
            if (settingsFile.query_exists(null)) {
                const [success, contents] = settingsFile.load_contents(null);
                if (success) {
                    const decoder = new TextDecoder('utf-8');
                    const jsonData = decoder.decode(contents);
                    const settingsData = JSON.parse(jsonData);
                    
                    Logger.debug(`_applySettingsUpdate: Applying settings: ${JSON.stringify(settingsData)}`);
                    
                    // Update icon position
                    if (settingsData.iconPosition) {
                        this.settings.set_string('icon-position', settingsData.iconPosition);
                        Logger.info(`_applySettingsUpdate: Icon position set to ${settingsData.iconPosition}`);
                    }
                    
                    // Update refresh interval
                    if (settingsData.refreshInterval) {
                        this.settings.set_int('refresh-interval', settingsData.refreshInterval);
                        Logger.info(`_applySettingsUpdate: Refresh interval set to ${settingsData.refreshInterval} seconds`);
                        // Restart the check interval with new value
                        this._restartCheckInterval();
                    }
                    
                    // Update API token and recreate ReleaseMonitoringAPI
                    if (settingsData.apiToken !== undefined) {
                        this.settings.set_string('release-monitoring-api-token', settingsData.apiToken || '');
                        Logger.info(`_applySettingsUpdate: API token ${settingsData.apiToken ? 'updated' : 'cleared'}`);
                        // Recreate the API instance with the new token
                        this.releaseMonitoringAPI = new ReleaseMonitoringAPI(settingsData.apiToken || null);
                    }

                    if (settingsData.rhelCdnCertPath !== undefined) {
                        this.settings.set_string('rhel-cdn-cert-path', settingsData.rhelCdnCertPath || '');
                    }
                    if (settingsData.rhelCdnKeyPath !== undefined) {
                        this.settings.set_string('rhel-cdn-key-path', settingsData.rhelCdnKeyPath || '');
                    }
                    if (settingsData.rhelCdnCaPath !== undefined) {
                        this.settings.set_string('rhel-cdn-ca-path', settingsData.rhelCdnCaPath || '');
                    }
                    if (settingsData.rhelCdnAutoRenew !== undefined) {
                        try {
                            this.settings.set_boolean('rhel-cdn-auto-renew', Boolean(settingsData.rhelCdnAutoRenew));
                        } catch (e) {
                            Logger.warn(`Could not set rhel-cdn-auto-renew: ${e.message}`);
                        }
                    }
                    if (settingsData.rhelCdnStatus !== undefined) {
                        try {
                            this.settings.set_string('rhel-cdn-status', String(settingsData.rhelCdnStatus || ''));
                        } catch (e) {
                            Logger.warn(`Could not set rhel-cdn-status: ${e.message}`);
                        }
                    }
                    if (this.redhatCdnAPI && (
                        settingsData.rhelCdnCertPath !== undefined ||
                        settingsData.rhelCdnKeyPath !== undefined ||
                        settingsData.rhelCdnCaPath !== undefined
                    )) {
                        this.redhatCdnAPI.setCertificatePaths(
                            this._getRhelCdnSetting('rhel-cdn-cert-path'),
                            this._getRhelCdnSetting('rhel-cdn-key-path'),
                            this._getRhelCdnSetting('rhel-cdn-ca-path')
                        );
                        Logger.info('_applySettingsUpdate: RHEL CDN certificate paths updated');
                    }
                    
                    // Delete the settings file
                    try {
                        settingsFile.delete(null);
                    } catch (e) {
                        Logger.warn(`Could not delete settings file: ${e.message}`);
                    }
                }
            }
        } catch (e) {
            Logger.error("Error applying settings update", e);
        }
    }
    
    _restartCheckInterval() {
        // Remove old interval
        if (this.checkInterval) {
            GLib.source_remove(this.checkInterval);
            this.checkInterval = null;
        }
        
        // Get new interval from settings
        const interval = this.settings.get_int('refresh-interval');
        Logger.info(`_restartCheckInterval: Starting check interval with ${interval} seconds`);
        
        // Start new interval
        this.checkInterval = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            interval,
            () => {
                this.checkForUpdates();
                return true; // Continue the timeout
            }
        );
    }

    /**
     * Safely terminate a process by PID
     * Tries SIGTERM first for graceful shutdown, then SIGKILL if needed
     * Uses GLib.spawn_async with argument arrays to avoid shell injection
     * @param {number} pid - Process ID to terminate
     * @param {string} processName - Name for logging purposes
     * @returns {boolean} - True if process was terminated, false otherwise
     */
    _terminateProcess(pid, processName = 'process') {
        if (!pid || pid <= 0) {
            return false;
        }
        
        try {
            // Check if process still exists
            // Note: /proc is Linux-specific, but GNOME Shell extensions only run on Linux
            const procPath = `/proc/${pid}`;
            const procFile = Gio.File.new_for_path(procPath);
            if (!procFile.query_exists(null)) {
                // Process already exited
                Logger.debug(`${processName} ${pid} already exited`);
                return true;
            }
            
            // Try SIGTERM first for graceful termination
            // Use spawn_async with argument array to avoid shell injection
            // PID is validated (must be > 0) and comes from our internal tracking
            Logger.debug(`Sending SIGTERM to ${processName} ${pid}`);
            const pidStr = pid.toString();
            try {
                const [termSuccess, termPid] = GLib.spawn_async(
                    null,
                    ['kill', '-TERM', pidStr],
                    null,
                    GLib.SpawnFlags.SEARCH_PATH,
                    null
                );
                
                if (termSuccess) {
                    // Wait for kill process to complete and check result
                    GLib.spawn_close_pid(termPid);
                    // Do not GLib.usleep() here — it freezes gnome-shell's main loop.
                    // Check if process still exists; fall through to SIGKILL if needed.
                    if (!procFile.query_exists(null)) {
                        Logger.debug(`${processName} ${pid} terminated gracefully with SIGTERM`);
                        return true;
                    }
                }
            } catch (termError) {
                Logger.debug(`SIGTERM failed for ${processName} ${pid}: ${termError.message}`);
            }
            
            // Process still running, use SIGKILL
            Logger.debug(`Sending SIGKILL to ${processName} ${pid}`);
            try {
                const [killSuccess, killPid] = GLib.spawn_async(
                    null,
                    ['kill', '-9', pidStr],
                    null,
                    GLib.SpawnFlags.SEARCH_PATH,
                    null
                );
                
                if (killSuccess) {
                    GLib.spawn_close_pid(killPid);
                    // Verify process was actually killed (no usleep — avoid shell jank)
                    if (!procFile.query_exists(null)) {
                        Logger.debug(`Killed ${processName} ${pid} with SIGKILL`);
                        return true;
                    } else {
                        Logger.warn(`SIGKILL sent to ${processName} ${pid} but process still exists`);
                        return false;
                    }
                } else {
                    Logger.warn(`Failed to spawn kill command for ${processName} ${pid}`);
                    return false;
                }
            } catch (killError) {
                Logger.warn(`SIGKILL failed for ${processName} ${pid}: ${killError.message}`);
                return false;
            }
        } catch (e) {
            Logger.warn(`Error terminating ${processName} ${pid}: ${e.message}`);
            return false;
        }
    }

    disable() {
        // Invalidate in-flight callbacks before they can clear the next
        // enable session's process handles or start renew while disabled.
        this._sessionGen = (this._sessionGen || 0) + 1;

        // Cancel in-flight RHEL cert helper
        if (this._rhelRenewProc) {
            try {
                this._rhelRenewProc.force_exit();
            } catch (e) {
                Logger.debug(`Could not cancel RHEL renew helper: ${e.message}`);
            }
            this._rhelRenewProc = null;
        }
        this._rhelRenewInProgress = false;
        if (this._rhelFetchProc) {
            try {
                this._rhelFetchProc.force_exit();
            } catch (e) {
                Logger.debug(`Could not cancel RHEL CDN fetch helper: ${e.message}`);
            }
            this._rhelFetchProc = null;
        }
        this._checkInProgress = false;

        // Remove signal monitor
        if (this._signalMonitor) {
            this._signalMonitor.cancel();
            this._signalMonitor = null;
        }
        
        // Disconnect signal handlers
        if (this._settingsChangedId) {
            this.settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = null;
        }
        
        // Kill spawned processes
        // Report window process ID is stored in the indicator
        const reportWindowPid = this.indicator ? this.indicator._reportWindowProcessId : null;
        if (reportWindowPid) {
            try {
                this._terminateProcess(reportWindowPid, 'report window');
                // Close the PID handle
                GLib.spawn_close_pid(reportWindowPid);
                // Clear the PID from indicator
                if (this.indicator) {
                    this.indicator._reportWindowProcessId = null;
                }
            } catch (e) {
                Logger.warn(`Error terminating report window process: ${e.message}`);
                // Try to close PID handle even if kill failed
                try {
                    GLib.spawn_close_pid(reportWindowPid);
                } catch (e2) {
                    // Ignore errors closing PID
                }
                // Clear the PID from indicator even if kill failed
                if (this.indicator) {
                    this.indicator._reportWindowProcessId = null;
                }
            }
        }
        
        if (this._settingsWindowProcessId) {
            try {
                this._terminateProcess(this._settingsWindowProcessId, 'settings window');
                // Close the PID handle
                GLib.spawn_close_pid(this._settingsWindowProcessId);
            } catch (e) {
                Logger.warn(`Error terminating settings window process: ${e.message}`);
                // Try to close PID handle even if kill failed
                try {
                    GLib.spawn_close_pid(this._settingsWindowProcessId);
                } catch (e2) {
                    // Ignore errors closing PID
                }
            }
            this._settingsWindowProcessId = null;
        }
        
        // Kill preferences window process (gnome-extensions prefs)
        // Note: The preferences window is managed by the Extensions app, so killing our process
        // might not close the window. We try to kill our tracked process first, then search for
        // any gnome-extensions processes that might be related to our extension.
        if (this._prefsProcessId) {
            try {
                this._terminateProcess(this._prefsProcessId, 'preferences');
                // Close the PID handle
                GLib.spawn_close_pid(this._prefsProcessId);
            } catch (e) {
                Logger.warn(`Error terminating preferences process: ${e.message}`);
                // Try to close PID handle even if kill failed
                try {
                    GLib.spawn_close_pid(this._prefsProcessId);
                } catch (e2) {
                    // Ignore errors closing PID
                }
            }
            this._prefsProcessId = null;
        }
        
        // Try to find and kill any gnome-extensions processes related to our extension
        // This is a best-effort attempt - the preferences window is managed by the Extensions app
        // and may remain open even after we kill related processes.
        try {
            const extensionUuid = this.metadata.uuid;
            // Use pgrep with a more specific pattern to avoid false matches:
            // - Must contain "gnome-extensions"
            // - Must contain "prefs" (for preferences window)
            // - Must contain the extension UUID
            // This ensures we only match the preferences window for our specific extension
            const [success, stdout] = GLib.spawn_command_line_sync(
                `pgrep -f "gnome-extensions.*prefs.*${extensionUuid}" || true`
            );
            if (success && stdout) {
                const decoder = new TextDecoder('utf-8');
                const pidsStr = decoder.decode(stdout).trim();
                if (pidsStr) {
                    const pids = pidsStr.split('\n').filter(pid => pid.trim() !== '');
                    for (const pid of pids) {
                        const pidNum = parseInt(pid.trim(), 10);
                        if (!isNaN(pidNum) && pidNum > 0) {
                            // Additional safety: verify the command line contains our UUID
                            // before terminating (defense in depth)
                            try {
                                const cmdlinePath = `/proc/${pidNum}/cmdline`;
                                const cmdlineFile = Gio.File.new_for_path(cmdlinePath);
                                if (cmdlineFile.query_exists(null)) {
                                    const [readSuccess, cmdlineContents] = cmdlineFile.load_contents(null);
                                    if (readSuccess) {
                                        const cmdlineDecoder = new TextDecoder('utf-8');
                                        const cmdline = cmdlineDecoder.decode(cmdlineContents);
                                        // Verify UUID is actually in the command line
                                        if (cmdline.includes(extensionUuid) && cmdline.includes('prefs')) {
                                            this._terminateProcess(pidNum, `gnome-extensions prefs (${extensionUuid})`);
                                        } else {
                                            Logger.debug(`Skipping process ${pidNum} - UUID not found in command line`);
                                        }
                                    }
                                }
                            } catch (verifyError) {
                                // If verification fails, skip this process to be safe
                                Logger.debug(`Could not verify process ${pidNum}: ${verifyError.message}`);
                            }
                        }
                    }
                }
            }
        } catch (e) {
            // pgrep might not be available or might fail - this is not critical
            Logger.warn(`Could not search for gnome-extensions processes: ${e.message}`);
        }
        
        // Remove UI elements
        if (this.indicator) {
            // Remove from panel before destroying
            const parent = this.indicator.get_parent();
            if (parent) {
                parent.remove_child(this.indicator);
            }
            this.indicator.destroy();
            this.indicator = null;
        }
        
        // Cancel intervals
        if (this.checkInterval) {
            GLib.source_remove(this.checkInterval);
            this.checkInterval = null;
        }
        
        // Clear references
        this.configManager = null;
        this.githubAPI = null;
        this.releaseMonitoringAPI = null;
        this.redhatCdnAPI = null;
        this.rockyGitAPI = null;
        this.settings = null;
    }

    async checkForUpdates() {
        if (this._checkInProgress) {
            Logger.debug('checkForUpdates: already running, skip');
            return;
        }
        const sessionGen = this._sessionGen;
        this._checkInProgress = true;
        try {
            await this._checkForUpdatesWork();
        } finally {
            if (sessionGen === this._sessionGen) {
                this._checkInProgress = false;
            }
        }
    }

    async _checkForUpdatesWork() {
        const sessionGen = this._sessionGen;
        // Reload config to get latest projects (in case they were added via prefs.js)
        this.configManager.load();
        const projects = this.configManager.getProjects();
        Logger.debug(`checkForUpdates: Checking ${projects.length} projects`);
        let hasNewReleases = false;

        // File/expiry check only — do not download CDN metadata in gnome-shell.
        const hasRhel = projects.some(p => p.source === 'rhel-cdn');
        if (hasRhel && this.redhatCdnAPI) {
            try {
                this.redhatCdnAPI.setCertificatePaths(
                    this._getRhelCdnSetting('rhel-cdn-cert-path'),
                    this._getRhelCdnSetting('rhel-cdn-key-path'),
                    this._getRhelCdnSetting('rhel-cdn-ca-path')
                );
                const health = await this.redhatCdnAPI.getCertHealth({liveProbe: false, major: '9'});
                if (this._sessionGen !== sessionGen) {
                    return;
                }
                if (health.status === 'missing') {
                    const cdnStatus = this._getRhelCdnSetting('rhel-cdn-status');
                    if (cdnStatus === 'connected' || cdnStatus === 'error') {
                        Logger.info(`RHEL CDN certs missing for a connected account: ${health.message}`);
                        await this._maybeRenewRhelEntitlement(health.message);
                        if (this._sessionGen !== sessionGen) {
                            return;
                        }
                        this.redhatCdnAPI.setCertificatePaths(
                            this._getRhelCdnSetting('rhel-cdn-cert-path'),
                            this._getRhelCdnSetting('rhel-cdn-key-path'),
                            this._getRhelCdnSetting('rhel-cdn-ca-path')
                        );
                    } else {
                        Logger.debug('RHEL entitlement certs not configured; Hydra kernel fetch does not need them');
                    }
                } else if (!health.ok || health.status === 'expiring') {
                    Logger.info(`RHEL CDN health: ${health.status} — ${health.message}`);
                    if (!health.ok) {
                        await this._maybeRenewRhelEntitlement(health.message);
                        this.redhatCdnAPI.setCertificatePaths(
                            this._getRhelCdnSetting('rhel-cdn-cert-path'),
                            this._getRhelCdnSetting('rhel-cdn-key-path'),
                            this._getRhelCdnSetting('rhel-cdn-ca-path')
                        );
                    } else if (health.status === 'expiring') {
                        await this._maybeRenewRhelEntitlement('certificate expiring soon');
                    }
                }
            } catch (e) {
                Logger.warn(`RHEL CDN health check failed: ${e.message}`);
            }
        }
        
        // Run sequentially to avoid ConfigManager save/load races wiping updates
        for (const project of projects) {
            if (this._sessionGen !== sessionGen) {
                return;
            }
            await (async () => {
            try {
                const source = project.source || 'github'; // Default to github for backward compatibility
                const versionFilter = project.versionFilter || null;
                
                let release = null;
                let projectIdentifier = '';
                
                if (source === 'release-monitoring') {
                    const projectName = project.projectName || project.owner; // Fallback to owner for compatibility
                    projectIdentifier = projectName;
                    Logger.debug(`checkForUpdates: Checking release-monitoring.org project "${projectName}"${versionFilter ? ` (filter: ${versionFilter})` : ''}`);
                    release = await this.releaseMonitoringAPI.getLatestRelease(projectName, versionFilter);
                } else if (source === 'rhel-cdn') {
                    const major = project.major || project.owner;
                    const arch = project.arch || 'x86_64';
                    projectIdentifier = `rhel-${major}/kernel`;
                    Logger.debug(`checkForUpdates: Checking RHEL ${major} kernel via CDN (${arch})`);
                    // Refresh cert paths from settings each check
                    this.redhatCdnAPI.setCertificatePaths(
                        this._getRhelCdnSetting('rhel-cdn-cert-path'),
                        this._getRhelCdnSetting('rhel-cdn-key-path'),
                        this._getRhelCdnSetting('rhel-cdn-ca-path')
                    );
                    release = await this._spawnRhelCdnFetch(major, arch);
                    if (release && release.cdn_auth_error) {
                        Logger.warn(`RHEL CDN auth failed, keeping Hydra result: ${release.cdn_auth_error}`);
                        await this._maybeRenewRhelEntitlement(release.cdn_auth_error);
                    }
                } else if (source === 'rocky-git') {
                    const branch = project.branch || project.repo;
                    projectIdentifier = `rocky/${branch}`;
                    Logger.debug(`checkForUpdates: Checking Rocky staging kernel branch ${branch}`);
                    release = await this.rockyGitAPI.getBranchTip(branch);
                } else {
                    // GitHub
                    projectIdentifier = `${project.owner}/${project.repo}`;
                    Logger.debug(`checkForUpdates: Checking GitHub ${projectIdentifier}${versionFilter ? ` (filter: ${versionFilter})` : ''}`);
                    release = await this.githubAPI.getLatestRelease(project.owner, project.repo, versionFilter);
                }
                
                if (release) {
                    const releaseVersion = release.tag_name || release.version || release.name;
                    Logger.debug(`checkForUpdates: Found release ${releaseVersion} for ${projectIdentifier}`);
                    Logger.debug(`checkForUpdates: Release object: ${JSON.stringify({tag_name: release.tag_name, version: release.version, name: release.name})}`);
                    
                    // Check if this is a new release
                    // We use published date as the primary indicator since version strings can be misleading
                    // (e.g., version filters might match older releases, or version formats might differ)
                    const isNewRelease = (() => {
                        // First successful observation: store baseline without notifying
                        if (!project.lastRelease) {
                            Logger.info(`checkForUpdates: No previous release for ${projectIdentifier}, storing baseline (no notification)`);
                            return false;
                        }

                        // Rocky import tips can keep the same NEVRA and timestamp
                        // while moving to a new commit. That is still a new build.
                        if (source === 'rocky-git'
                            && release.commit_id
                            && project.lastRelease.commit_id
                            && release.commit_id !== project.lastRelease.commit_id) {
                            Logger.info(`checkForUpdates: Rocky commit changed from ${project.lastRelease.commit_id} to ${release.commit_id} for ${projectIdentifier}`);
                            return true;
                        }
                        
                        // Get published dates for comparison (most reliable indicator)
                        const releaseDate = release.published_at ? new Date(release.published_at) : null;
                        const lastReleaseDate = project.lastRelease.published_at
                            ? new Date(project.lastRelease.published_at)
                            : null;
                        
                        // If both dates are available, compare them
                        if (releaseDate && lastReleaseDate) {
                            if (releaseDate > lastReleaseDate) {
                                Logger.info(`checkForUpdates: Date changed from ${lastReleaseDate.toISOString()} to ${releaseDate.toISOString()} for ${projectIdentifier}`);
                                return true;
                            } else if (releaseDate < lastReleaseDate) {
                                Logger.info(`checkForUpdates: Release date is older (${releaseDate.toISOString()} < ${lastReleaseDate.toISOString()}) for ${projectIdentifier}, not marking as new`);
                                return false;
                            }
                            // Dates are equal, check version string as fallback
                        }
                        
                        // If dates aren't available or are equal, compare version strings
                        // But only mark as new if version is actually different (not just different format)
                        const lastReleaseVersion = project.lastRelease.tag_name || project.lastRelease.version || project.lastRelease.name;
                        if (lastReleaseVersion !== releaseVersion) {
                            // If dates are equal, don't mark as new (might be a re-tag or version filter matching older release)
                            // Exception: RHEL CDN/Security Data versions can change with identical published timestamps
                            if (releaseDate && lastReleaseDate && releaseDate.getTime() === lastReleaseDate.getTime()) {
                                if (source === 'rhel-cdn' || source === 'rocky-git') {
                                    Logger.info(`checkForUpdates: Version changed from ${lastReleaseVersion} to ${releaseVersion} for ${projectIdentifier} (equal dates)`);
                                    return true;
                                }
                                Logger.info(`checkForUpdates: Version changed from ${lastReleaseVersion} to ${releaseVersion} for ${projectIdentifier}, but dates are equal - not marking as new`);
                                return false;
                            }
                            // For release-monitoring.org, if dates aren't available, we have to rely on version strings
                            // This is less reliable but necessary when dates aren't provided
                            if (source === 'release-monitoring' && !releaseDate) {
                                Logger.info(`checkForUpdates: Version changed from ${lastReleaseVersion} to ${releaseVersion} for ${projectIdentifier} (no date available, using version comparison)`);
                                return true;
                            }
                            if (source === 'rhel-cdn' || source === 'rocky-git') {
                                Logger.info(`checkForUpdates: Version changed from ${lastReleaseVersion} to ${releaseVersion} for ${projectIdentifier}`);
                                return true;
                            }
                            // If we have a newer date (or dates are unavailable), version change indicates new release
                            if (!releaseDate || !lastReleaseDate || releaseDate > lastReleaseDate) {
                                Logger.info(`checkForUpdates: Version changed from ${lastReleaseVersion} to ${releaseVersion} for ${projectIdentifier}`);
                                return true;
                            }
                            // If date is older, don't mark as new (version filter might have matched older release)
                            Logger.info(`checkForUpdates: Version changed from ${lastReleaseVersion} to ${releaseVersion} for ${projectIdentifier}, but date is older - not marking as new`);
                            return false;
                        }
                        
                        // No change detected
                        return false;
                    })();
                    
                    // Always update the config with the latest release info
                    Logger.debug(`checkForUpdates: Calling updateProjectRelease for ${projectIdentifier} with release version ${releaseVersion}, isNewRelease: ${isNewRelease}`);
                    try {
                        const versionFilter = project.versionFilter || null;
                        if (source === 'release-monitoring') {
                            this.configManager.updateProjectRelease(
                                null, // owner not used for release-monitoring
                                null, // repo not used for release-monitoring
                                release,
                                source,
                                project.projectName || project.owner,
                                versionFilter,
                                isNewRelease
                            );
                        } else if (source === 'rhel-cdn') {
                            this.configManager.updateProjectRelease(
                                project.major,
                                null,
                                release,
                                source,
                                `rhel-${project.major}/kernel`,
                                null,
                                isNewRelease
                            );
                        } else if (source === 'rocky-git') {
                            this.configManager.updateProjectRelease(
                                project.branch,
                                null,
                                release,
                                source,
                                `rocky/${project.branch}`,
                                null,
                                isNewRelease
                            );
                        } else {
                            this.configManager.updateProjectRelease(
                                project.owner,
                                project.repo,
                                release,
                                source,
                                null, // projectName not used for GitHub
                                versionFilter,
                                isNewRelease
                            );
                        }
                        Logger.debug(`checkForUpdates: updateProjectRelease completed for ${projectIdentifier}`);
                        // Verify the update by reloading and checking
                        this.configManager.load();
                        const updatedProject = this.configManager.getProjects().find(
                            p => {
                                if (source === 'release-monitoring') {
                                    return p.source === 'release-monitoring' && p.projectName === (project.projectName || project.owner);
                                }
                                if (source === 'rhel-cdn') {
                                    return p.source === 'rhel-cdn' && String(p.major) === String(project.major);
                                }
                                if (source === 'rocky-git') {
                                    return p.source === 'rocky-git' && String(p.branch) === String(project.branch);
                                }
                                return (p.source === 'github' || !p.source) && p.owner === project.owner && p.repo === project.repo;
                            }
                        );
                        if (updatedProject && updatedProject.lastRelease) {
                            const savedVersion = updatedProject.lastRelease.tag_name || updatedProject.lastRelease.version || updatedProject.lastRelease.name;
                            Logger.info(`checkForUpdates: Verified saved version is ${savedVersion} for ${projectIdentifier}`);
                            // Keep in-memory project fresh for later iterations in this run
                            project.lastRelease = updatedProject.lastRelease;
                            project.lastChecked = updatedProject.lastChecked;
                        } else {
                            Logger.error(`checkForUpdates: WARNING - Could not verify saved release for ${projectIdentifier}`);
                        }
                    } catch (e) {
                        Logger.error(`checkForUpdates: Error updating project release: ${e.message}`, e);
                    }
                    
                    // Check if this is a new release
                    if (isNewRelease) {
                        hasNewReleases = true;
                        
                        // Show notification
                        const displayName = source === 'release-monitoring' 
                            ? projectIdentifier 
                            : (source === 'rhel-cdn'
                                ? `RHEL ${project.major} kernel`
                                : (source === 'rocky-git'
                                    ? `Rocky ${project.branch} kernel`
                                    : projectIdentifier));
                        try {
                            this.showNotification(
                                `New release: ${displayName}`,
                                `${release.name || releaseVersion} (${releaseVersion})`,
                                release.html_url || `https://release-monitoring.org/project/?name=${encodeURIComponent(projectIdentifier)}`
                            );
                        } catch (notifyErr) {
                            Logger.warn(`showNotification failed for ${projectIdentifier}: ${notifyErr.message}`);
                        }
                    }
                    
                } else {
                    Logger.info(`checkForUpdates: No releases found for ${projectIdentifier}`);
                }
            } catch (e) {
                const projectIdentifier = project.source === 'release-monitoring' 
                    ? (project.projectName || project.owner || 'unknown')
                    : (project.source === 'rhel-cdn'
                        ? `rhel-${project.major}/kernel`
                        : (project.source === 'rocky-git'
                            ? `rocky/${project.branch}`
                            : `${project.owner}/${project.repo}`));
                Logger.error(`Error checking ${projectIdentifier}: ${e.message}`, e);

                // Persist failure so the report window can show stale/error state
                try {
                    const source = project.source || 'github';
                    if (source === 'rhel-cdn') {
                        this.configManager.updateProjectError(
                            project.major, null, e.message, source, `rhel-${project.major}/kernel`, null
                        );
                    } else if (source === 'rocky-git') {
                        this.configManager.updateProjectError(
                            project.branch, null, e.message, source, `rocky/${project.branch}`, null
                        );
                    } else if (source === 'release-monitoring') {
                        this.configManager.updateProjectError(
                            null, null, e.message, source, project.projectName || project.owner, project.versionFilter || null
                        );
                    } else {
                        this.configManager.updateProjectError(
                            project.owner, project.repo, e.message, source, null, project.versionFilter || null
                        );
                    }
                } catch (persistErr) {
                    Logger.warn(`Could not persist lastError: ${persistErr.message}`);
                }
            }
            })();
        }
        
        // Update indicator icon and rebuild menu once after all projects
        if (this.indicator) {
            this.indicator.updateIcon(hasNewReleases);
            GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                if (this.indicator) {
                    this.indicator._buildMenu();
                }
                return false;
            });
        }
    }

    showNotification(title, body, url) {
        // GNOME 49+: SystemNotificationSource was removed; Main.notify is stable.
        // Keep url activation best-effort via default handler when possible.
        try {
            Main.notify(title, body);
        } catch (e) {
            Logger.warn(`Main.notify failed: ${e.message}`);
        }
        if (url) {
            try {
                // Also try richer tray notification when available
                if (MessageTray.Source && MessageTray.Notification) {
                    const source = new MessageTray.Source({
                        title: 'Release Monitor',
                        iconName: 'software-update-available-symbolic',
                    });
                    Main.getMessageTray().add(source);
                    const notification = new MessageTray.Notification({
                        source,
                        title,
                        body,
                        isTransient: true,
                    });
                    notification.connect('activated', () => {
                        try {
                            Gio.AppInfo.launch_default_for_uri(url, null);
                        } catch (err) {
                            Logger.warn(`Error opening URL: ${err.message}`);
                        }
                    });
                    source.addNotification(notification);
                }
            } catch (e) {
                Logger.debug(`Rich notification unavailable: ${e.message}`);
            }
        }
    }
}
