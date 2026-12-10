/**
 * Red Hat CDN credential storage via GNOME Keyring (Secret Service / libsecret).
 *
 * Never write username/password to GSettings, projects.json, or signal JSON.
 */
import Secret from 'gi://Secret?version=1';
import GLib from 'gi://GLib';
import * as Logger from './logger.js';

const SCHEMA = new Secret.Schema(
    'org.gnome.ReleaseMonitor.RhelCdn',
    Secret.SchemaFlags.NONE,
    {
        'application': Secret.SchemaAttributeType.STRING,
        'service': Secret.SchemaAttributeType.STRING,
    }
);

const ATTRS = {
    application: 'release-monitor',
    service: 'rhel-cdn',
};

const LABEL = 'Release Monitor RHEL CDN';

/**
 * Store Red Hat username and password in the keyring.
 *
 * The secret value is JSON: {"username":"...","password":"..."}.
 *
 * @param {string} username
 * @param {string} password
 * @returns {boolean}
 */
export function store(username, password) {
    if (!username || !password) {
        return false;
    }
    try {
        const payload = JSON.stringify({username, password});
        Secret.password_store_sync(
            SCHEMA,
            ATTRS,
            Secret.COLLECTION_DEFAULT,
            LABEL,
            payload,
            null
        );
        return true;
    } catch (e) {
        Logger.error(`rhelCredentials.store failed: ${e.message}`, e);
        return false;
    }
}

/**
 * Look up stored credentials.
 *
 * @returns {{username: string, password: string}|null}
 */
export function lookup() {
    try {
        const payload = Secret.password_lookup_sync(SCHEMA, ATTRS, null);
        if (!payload) {
            return null;
        }
        const data = JSON.parse(payload);
        if (!data.username || !data.password) {
            return null;
        }
        return {username: data.username, password: data.password};
    } catch (e) {
        Logger.debug(`rhelCredentials.lookup: ${e.message}`);
        return null;
    }
}

/**
 * Return stored username only (safe for UI display).
 *
 * @returns {string|null}
 */
export function lookupUsername() {
    const creds = lookup();
    return creds ? creds.username : null;
}

/**
 * Whether credentials are stored.
 *
 * @returns {boolean}
 */
export function hasCredentials() {
    return lookup() !== null;
}

/**
 * Clear stored credentials.
 *
 * @returns {boolean}
 */
export function clear() {
    try {
        Secret.password_clear_sync(SCHEMA, ATTRS, null);
        return true;
    } catch (e) {
        Logger.warn(`rhelCredentials.clear failed: ${e.message}`);
        return false;
    }
}

function _parsePayload(payload) {
    if (!payload) {
        return null;
    }
    try {
        const data = JSON.parse(payload);
        if (!data.username || !data.password) {
            return null;
        }
        return {username: data.username, password: data.password};
    } catch (e) {
        return null;
    }
}

/**
 * Async keyring lookup. Settings and the Shell must not call the sync
 * libsecret APIs on the GTK thread.
 *
 * @returns {Promise<{username: string, password: string}|null>}
 */
export function lookupAsync() {
    return new Promise((resolve) => {
        try {
            Secret.password_lookup(SCHEMA, ATTRS, null, (_source, result) => {
                try {
                    resolve(_parsePayload(Secret.password_lookup_finish(result)));
                } catch (e) {
                    Logger.debug(`rhelCredentials.lookupAsync: ${e.message}`);
                    resolve(null);
                }
            });
        } catch (e) {
            Logger.debug(`rhelCredentials.lookupAsync: ${e.message}`);
            resolve(null);
        }
    });
}

/**
 * @param {string} username
 * @param {string} password
 * @returns {Promise<boolean>}
 */
export function storeAsync(username, password) {
    return new Promise((resolve) => {
        if (!username || !password) {
            resolve(false);
            return;
        }
        try {
            const payload = JSON.stringify({username, password});
            Secret.password_store(
                SCHEMA,
                ATTRS,
                Secret.COLLECTION_DEFAULT,
                LABEL,
                payload,
                null,
                (_source, result) => {
                    try {
                        Secret.password_store_finish(result);
                        resolve(true);
                    } catch (e) {
                        Logger.error(`rhelCredentials.storeAsync failed: ${e.message}`, e);
                        resolve(false);
                    }
                }
            );
        } catch (e) {
            Logger.error(`rhelCredentials.storeAsync failed: ${e.message}`, e);
            resolve(false);
        }
    });
}

/**
 * @returns {Promise<boolean>}
 */
export function clearAsync() {
    return new Promise((resolve) => {
        try {
            Secret.password_clear(SCHEMA, ATTRS, null, (_source, result) => {
                try {
                    Secret.password_clear_finish(result);
                    resolve(true);
                } catch (e) {
                    Logger.warn(`rhelCredentials.clearAsync failed: ${e.message}`);
                    resolve(false);
                }
            });
        } catch (e) {
            Logger.warn(`rhelCredentials.clearAsync failed: ${e.message}`);
            resolve(false);
        }
    });
}

/**
 * Whether podman is available on PATH.
 *
 * @returns {boolean}
 */
export function podmanAvailable() {
    try {
        return Boolean(GLib.find_program_in_path('podman'));
    } catch (e) {
        return false;
    }
}
