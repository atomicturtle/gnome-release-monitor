#!/usr/bin/env gjs

import Gtk from 'gi://Gtk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Adw from 'gi://Adw?version=1';
import * as RhelCredentials from './rhelCredentials.js';

Adw.init();

// Read settings from command line arguments
// Expected: settings-window.js <extension-path> <version> <interval> <position> [api-token] [cert] [key] [ca] [auto-renew] [cdn-status]
const args = ARGV;
if (args.length < 2) {
    console.error('Usage: settings-window.js <extension-path> <version> [current-interval] [current-position] [api-token] [cert-path] [key-path] [ca-path] [auto-renew] [cdn-status]');
    imports.system.exit(1);
}

const extensionPath = args[0];
const version = args[1] || '1';
const currentInterval = args.length > 2 ? parseInt(args[2], 10) : 1800;
const currentPosition = args.length > 3 ? args[3] : 'right';
const currentApiToken = args.length > 4 ? args[4] : '';
const currentCertPath = args.length > 5 ? args[5] : '';
const currentKeyPath = args.length > 6 ? args[6] : '';
const currentCaPath = args.length > 7 ? args[7] : '';
const currentAutoRenew = args.length > 8 ? (args[8] === '1' || args[8] === 'true') : true;
const currentCdnStatus = args.length > 9 ? args[9] : '';

// Create application for theme support
const app = new Adw.Application({
    application_id: 'org.gnome.ReleaseMonitor.Settings',
    flags: Gio.ApplicationFlags.FLAGS_NONE
});

let window = null;

// Handle application activate signal
app.connect('activate', () => {
    if (!window) {
        // Window should already be created in startup
        return;
    }
    // Present window without forcing focus
    window.present();
});

// Wait for application startup before creating window
app.connect('startup', () => {
    console.log('Settings application startup - creating window...');
    window = new Adw.ApplicationWindow({
        application: app
    });
    window.set_title(`Release Monitor - Settings (v${version})`);
    window.set_default_size(520, 780);
    window.set_resizable(true);
    window.set_deletable(true);
    window.set_modal(false);
    
    // Add a header bar to show title and window controls
    const headerBar = new Adw.HeaderBar();
    headerBar.set_show_end_title_buttons(true);
    headerBar.set_show_start_title_buttons(true);
    
    // Ensure window follows system dark/light mode
    const styleManager = Adw.StyleManager.get_default();
    // Check system color-scheme preference
    try {
        const settings = Gio.Settings.new('org.gnome.desktop.interface');
        // Try color-scheme first (GNOME 42+)
        let colorScheme = null;
        try {
            colorScheme = settings.get_string('color-scheme');
        } catch (e) {
            // Fallback: check gtk-theme for dark variants
            const gtkTheme = settings.get_string('gtk-theme');
            if (gtkTheme && gtkTheme.toLowerCase().includes('dark')) {
                colorScheme = 'prefer-dark';
            } else {
                colorScheme = 'prefer-light';
            }
        }
        
        if (colorScheme === 'prefer-dark') {
            styleManager.set_color_scheme(Adw.ColorScheme.FORCE_DARK);
        } else if (colorScheme === 'prefer-light') {
            styleManager.set_color_scheme(Adw.ColorScheme.FORCE_LIGHT);
        } else if (colorScheme === 'default') {
            // When default, check if system is actually in dark mode
            if (styleManager.get_dark()) {
                styleManager.set_color_scheme(Adw.ColorScheme.FORCE_DARK);
            } else {
                styleManager.set_color_scheme(Adw.ColorScheme.FORCE_LIGHT);
            }
        } else {
            // Fallback: check if dark mode is active
            if (styleManager.get_dark()) {
                styleManager.set_color_scheme(Adw.ColorScheme.FORCE_DARK);
            } else {
                styleManager.set_color_scheme(Adw.ColorScheme.FORCE_LIGHT);
            }
        }
    } catch (e) {
        // Fallback: use default (follows system)
        styleManager.set_color_scheme(Adw.ColorScheme.DEFAULT);
    }
    
    console.log('Creating mainBox...');
    const mainBox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 20,
        margin_start: 20,
        margin_end: 20,
        margin_top: 20,
        margin_bottom: 20
    });
    
    const titleLabel = new Gtk.Label({
        label: '<b>Release Monitor - Settings</b>',
        use_markup: true,
        halign: Gtk.Align.START
    });
    titleLabel.set_visible(true);
    mainBox.append(titleLabel);
    
    // Use settings passed as arguments (already loaded above)
    console.log(`Settings window: Current interval is ${currentInterval} seconds, position is ${currentPosition}`);
    
    // Icon Position setting
    const iconPositionBox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 10
    });
    
    const iconPositionLabel = new Gtk.Label({
        label: '<b>Icon Position</b>',
        use_markup: true,
        halign: Gtk.Align.START
    });
    iconPositionBox.append(iconPositionLabel);
    
    const iconPositionDesc = new Gtk.Label({
        label: 'Choose where to display the icon on the panel',
        halign: Gtk.Align.START,
        wrap: true
    });
    iconPositionBox.append(iconPositionDesc);
    
    const iconPositionCombo = new Gtk.ComboBoxText();
    iconPositionCombo.append('left', 'Left');
    iconPositionCombo.append('center', 'Center');
    iconPositionCombo.append('right', 'Right');
    iconPositionCombo.set_active_id(currentPosition);
    iconPositionBox.append(iconPositionCombo);
    
    mainBox.append(iconPositionBox);
    
    // Refresh Interval setting
    const refreshIntervalBox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 10
    });
    
    const refreshIntervalLabel = new Gtk.Label({
        label: '<b>Refresh Interval</b>',
        use_markup: true,
        halign: Gtk.Align.START
    });
    refreshIntervalBox.append(refreshIntervalLabel);
    
    const refreshIntervalDesc = new Gtk.Label({
        label: 'How often to check for new releases (in minutes)',
        halign: Gtk.Align.START,
        wrap: true
    });
    refreshIntervalBox.append(refreshIntervalDesc);
    
    const currentMinutes = Math.floor(currentInterval / 60);
    const adjustment = new Gtk.Adjustment({
        value: currentMinutes,
        lower: 1,
        upper: 1440,
        step_increment: 1,
        page_increment: 10
    });
    
    const refreshIntervalSpin = new Gtk.SpinButton({
        adjustment: adjustment,
        numeric: true,
        climb_rate: 1,
        digits: 0
    });
    refreshIntervalSpin.set_value(currentMinutes);
    refreshIntervalBox.append(refreshIntervalSpin);
    
    mainBox.append(refreshIntervalBox);
    
    // API Token setting (for release-monitoring.org)
    const apiTokenBox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 10
    });
    
    const apiTokenLabel = new Gtk.Label({
        label: '<b>Release-monitoring.org API Token</b>',
        use_markup: true,
        halign: Gtk.Align.START
    });
    apiTokenBox.append(apiTokenLabel);
    
    const apiTokenDesc = new Gtk.Label({
        label: 'API token to bypass bot protection. Get your token from https://release-monitoring.org/settings/',
        halign: Gtk.Align.START,
        wrap: true
    });
    apiTokenBox.append(apiTokenDesc);
    
    const apiTokenEntry = new Gtk.Entry({
        placeholder_text: 'Enter your API token (optional)',
        visibility: false, // Hide token for security
        text: currentApiToken || ''
    });
    apiTokenBox.append(apiTokenEntry);
    
    mainBox.append(apiTokenBox);

    // RHEL CDN entitlement (in-app managed)
    const rhelCertBox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 10
    });

    const rhelCertLabel = new Gtk.Label({
        label: '<b>RHEL CDN Entitlement</b>',
        use_markup: true,
        halign: Gtk.Align.START
    });
    rhelCertBox.append(rhelCertLabel);

    const rhelCertDesc = new Gtk.Label({
        label: 'Connect with your Red Hat account to monitor RHEL kernels via CDN. Credentials are stored in GNOME Keyring (never in settings files). Requires Podman. Without a connection, kernel checks use public Hydra errata.',
        halign: Gtk.Align.START,
        wrap: true
    });
    rhelCertBox.append(rhelCertDesc);

    const certsDir = GLib.build_filenamev([GLib.get_user_config_dir(), 'release-monitor', 'certs']);
    const hasLocalCerts = (() => {
        try {
            const dir = Gio.File.new_for_path(certsDir);
            if (!dir.query_exists(null)) {
                return false;
            }
            const enumerator = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            let hasKey = false;
            while ((info = enumerator.next_file(null)) !== null) {
                if (info.get_name().endsWith('-key.pem')) {
                    hasKey = true;
                    break;
                }
            }
            enumerator.close(null);
            return hasKey;
        } catch (e) {
            return false;
        }
    })();
    const podmanOk = RhelCredentials.podmanAvailable();

    let initialStatus = currentCdnStatus || '';
    if (!podmanOk) {
        initialStatus = 'Podman not found — install podman to connect (e.g. dnf install podman)';
    } else if (hasLocalCerts) {
        initialStatus = initialStatus || 'Certificates present';
    } else {
        initialStatus = initialStatus || 'Needs setup — enter Red Hat credentials and click Connect';
    }

    const rhelStatusLabel = new Gtk.Label({
        label: initialStatus,
        halign: Gtk.Align.START,
        wrap: true,
        selectable: true
    });
    rhelCertBox.append(rhelStatusLabel);

    const setRhelStatus = (text) => {
        rhelStatusLabel.set_label(text || '');
    };

    const rhUserEntry = new Gtk.Entry({
        placeholder_text: 'Red Hat username',
        text: ''
    });
    RhelCredentials.lookupAsync().then((creds) => {
        if (!creds) {
            return;
        }
        if (!rhUserEntry.get_text()) {
            rhUserEntry.set_text(creds.username);
        }
        if (hasLocalCerts) {
            setRhelStatus(currentCdnStatus || `Connected as ${creds.username}`);
        } else {
            setRhelStatus(`Credentials saved for ${creds.username}, but certificates are missing — click Connect / Renew`);
        }
    });
    rhelCertBox.append(rhUserEntry);

    const rhPassEntry = new Gtk.Entry({
        placeholder_text: 'Red Hat password',
        visibility: false,
        text: ''
    });
    rhelCertBox.append(rhPassEntry);

    const autoRenewCheck = new Gtk.CheckButton({
        label: 'Automatically renew CDN certificates when they fail or expire',
        active: currentAutoRenew
    });
    rhelCertBox.append(autoRenewCheck);

    let helperProc = null;
    const setBusy = (busy) => {
        connectButton.set_sensitive(!busy);
        disconnectButton.set_sensitive(!busy);
        saveButton.set_sensitive(!busy);
        cancelButton.set_sensitive(!busy);
    };

    const writeSignal = (name, contents = '') => {
        const configDir = GLib.get_user_config_dir();
        const signalDir = GLib.build_filenamev([configDir, 'release-monitor', 'signals']);
        const signalDirFile = Gio.File.new_for_path(signalDir);
        if (!signalDirFile.query_exists(null)) {
            signalDirFile.make_directory_with_parents(null);
        }
        const file = Gio.File.new_for_path(GLib.build_filenamev([signalDir, name]));
        const encoder = new TextEncoder();
        file.replace_contents(encoder.encode(contents), null, false, Gio.FileCreateFlags.NONE, null);
    };

    const runHelper = (mode, username, password) => {
        return new Promise((resolve) => {
            const helperPath = GLib.build_filenamev([extensionPath, 'rhelCertHelper.js']);
            if (!Gio.File.new_for_path(helperPath).query_exists(null)) {
                resolve({ok: false, message: `Helper not found: ${helperPath}`});
                return;
            }
            if (!RhelCredentials.podmanAvailable()) {
                resolve({
                    ok: false,
                    message: 'Podman not found. Install it first (e.g. dnf install podman / apt install podman).',
                });
                return;
            }

            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
            });
            if (username) {
                launcher.setenv('RH_USER', username, true);
            }
            if (password) {
                launcher.setenv('RH_PASSWORD', password, true);
            }
            launcher.setenv('UNREGISTER_AFTER', '0', true);

            try {
                helperProc = launcher.spawnv(['gjs', '-m', helperPath, extensionPath, mode]);
            } catch (e) {
                resolve({ok: false, message: e.message});
                return;
            }

            helperProc.communicate_utf8_async(null, null, (proc, result) => {
                try {
                    const [, stdout, stderr] = proc.communicate_utf8_finish(result);
                    const ok = proc.get_successful();
                    const msg = ((stderr || '') + '\n' + (stdout || '')).trim();
                    helperProc = null;
                    resolve({ok, message: msg.split('\n').filter(Boolean).pop() || (ok ? 'OK' : 'Failed')});
                } catch (e) {
                    helperProc = null;
                    resolve({ok: false, message: e.message});
                }
            });
        });
    };

    const connectButton = new Gtk.Button({
        label: 'Connect / Renew',
        css_classes: ['suggested-action']
    });
    connectButton.connect('clicked', async () => {
        const username = rhUserEntry.get_text().trim();
        let password = rhPassEntry.get_text();
        if (!username) {
            setRhelStatus('Enter your Red Hat username.');
            return;
        }
        // Prefer typed password; fall back to Keyring for renew without retyping
        if (!password) {
            const stored = await RhelCredentials.lookupAsync();
            if (stored && stored.username === username) {
                password = stored.password;
            }
        }
        if (!password) {
            setRhelStatus('Enter your Red Hat password (or save credentials first).');
            return;
        }

        setBusy(true);
        setRhelStatus('Connecting… this may take a minute (Podman pull / RHSM register).');
        const result = await runHelper('setup', username, password);
        if (result.ok) {
            await RhelCredentials.storeAsync(username, password);
            rhPassEntry.set_text('');
            setRhelStatus(`Connected as ${username}`);
            writeSignal('certs-updated', '');
            writeSignal('reload', '');
        } else {
            setRhelStatus(`Connect failed: ${result.message}`);
        }
        setBusy(false);
    });
    rhelCertBox.append(connectButton);

    const disconnectButton = new Gtk.Button({
        label: 'Disconnect / Forget'
    });
    disconnectButton.connect('clicked', async () => {
        setBusy(true);
        setRhelStatus('Disconnecting…');
        const result = await runHelper('disconnect', null, null);
        await RhelCredentials.clearAsync();
        rhPassEntry.set_text('');
        if (result.ok) {
            setRhelStatus('Disconnected. Certificates and Keyring credentials removed.');
            writeSignal('certs-updated', '');
        } else {
            setRhelStatus(`Disconnect finished with issues: ${result.message}`);
            writeSignal('certs-updated', '');
        }
        setBusy(false);
    });
    rhelCertBox.append(disconnectButton);

    // Advanced: manual path overrides
    const advancedExpander = new Gtk.Expander({
        label: 'Advanced: manual certificate paths'
    });
    const advancedBox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 8,
        margin_top: 8
    });
    const certEntry = new Gtk.Entry({
        placeholder_text: 'Entitlement cert .pem path (optional)',
        text: currentCertPath || ''
    });
    advancedBox.append(certEntry);
    const keyEntry = new Gtk.Entry({
        placeholder_text: 'Entitlement key -key.pem path (optional)',
        text: currentKeyPath || ''
    });
    advancedBox.append(keyEntry);
    const caEntry = new Gtk.Entry({
        placeholder_text: 'redhat-uep.pem path (optional)',
        text: currentCaPath || ''
    });
    advancedBox.append(caEntry);
    advancedExpander.set_child(advancedBox);
    rhelCertBox.append(advancedExpander);

    mainBox.append(rhelCertBox);

    // Buttons
    const buttonBox = new Gtk.Box({
        orientation: Gtk.Orientation.HORIZONTAL,
        spacing: 10,
        halign: Gtk.Align.END,
        margin_top: 20
    });

    const cancelButton = new Gtk.Button({
        label: 'Cancel'
    });
    cancelButton.connect('clicked', () => {
        if (helperProc) {
            try {
                helperProc.force_exit();
            } catch (e) {
                // ignore
            }
        }
        app.quit();
    });
    buttonBox.append(cancelButton);

    const saveButton = new Gtk.Button({
        label: 'Save',
        css_classes: ['suggested-action']
    });
    saveButton.connect('clicked', async () => {
        const newPosition = iconPositionCombo.get_active_id();
        const newMinutes = refreshIntervalSpin.get_value_as_int();
        const newInterval = newMinutes * 60;
        const newApiToken = apiTokenEntry.get_text().trim() || '';
        const newCertPath = certEntry.get_text().trim() || '';
        const newKeyPath = keyEntry.get_text().trim() || '';
        const newCaPath = caEntry.get_text().trim() || '';
        const newAutoRenew = autoRenewCheck.get_active();

        // Optionally store credentials if both fields filled on Save
        const username = rhUserEntry.get_text().trim();
        const password = rhPassEntry.get_text();
        if (username && password) {
            await RhelCredentials.storeAsync(username, password);
            rhPassEntry.set_text('');
        }

        const settingsData = {
            iconPosition: newPosition,
            refreshInterval: newInterval,
            apiToken: newApiToken,
            rhelCdnCertPath: newCertPath,
            rhelCdnKeyPath: newKeyPath,
            rhelCdnCaPath: newCaPath,
            rhelCdnAutoRenew: newAutoRenew,
            rhelCdnStatus: rhelStatusLabel.get_label() || ''
        };

        const configDir = GLib.get_user_config_dir();
        const signalDir = GLib.build_filenamev([configDir, 'release-monitor', 'signals']);
        const signalDirFile = Gio.File.new_for_path(signalDir);
        if (!signalDirFile.query_exists(null)) {
            signalDirFile.make_directory_with_parents(null);
        }

        try {
            const settingsFile = Gio.File.new_for_path(GLib.build_filenamev([signalDir, 'settings-update.json']));
            const encoder = new TextEncoder();
            settingsFile.replace_contents(encoder.encode(JSON.stringify(settingsData)), null, false, Gio.FileCreateFlags.NONE, null);
            const signalFile = Gio.File.new_for_path(GLib.build_filenamev([signalDir, 'update-settings']));
            signalFile.replace_contents('', null, false, Gio.FileCreateFlags.NONE, null);
            console.log('Settings saved to signal file');
            app.quit();
        } catch (e) {
            console.error(`Error saving settings: ${e.message}`);
        }
    });
    buttonBox.append(saveButton);

    mainBox.append(buttonBox);
    
    // For Adw.ApplicationWindow, we add header bar to content, not use set_titlebar()
    // Create a main container that includes both header bar and content
    const mainContainer = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL
    });
    mainContainer.append(headerBar);
    mainContainer.append(mainBox);
    
    // Set the main content (which includes header bar)
    window.set_content(mainContainer);
    console.log('Content set on window');
    
    // Ensure content is visible and expands
    mainBox.set_visible(true);
    mainBox.set_vexpand(true);
    mainBox.set_hexpand(true);
    console.log('mainBox visibility and expansion set');
    
    // Connect close handler
    window.connect('close-request', () => {
        console.log('Window close requested');
        // Close the window and quit the application
        app.quit();
        return true; // Allow window to close
    });
    
    // Show and present the window
    window.set_visible(true);
    console.log('Window visibility set to true');
    // Present window asynchronously with low priority to avoid blocking
    GLib.idle_add(GLib.PRIORITY_LOW, () => {
        window.present();
        console.log('Window presented');
        return false; // Don't repeat
    });
    
    // Debug: log that window is ready
    console.log('Window created and content set - all done');
});

// Handle application shutdown
app.connect('shutdown', () => {
    // Cleanup if needed
});

// Start the application - run() will handle activation
try {
    // For Adw.Application, we pass command line arguments
    // The activate signal will be emitted automatically
    const exitCode = app.run([]);
    console.log(`Application exited with code: ${exitCode}`);
} catch (e) {
    console.error(`Error in application: ${e.message}`);
    console.error(e.stack);
    // Exit with error code
    imports.system.exit(1);
}

