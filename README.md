# Release Monitor

A GNOME Shell extension that monitors GitHub projects, release-monitoring.org, RHEL kernel errata, and Rocky staging kernel git branches for new releases and notifies you when they become available.

Supports GNOME Shell 45–51 (Fedora 44 / GNOME 50 and Fedora 45 / GNOME 51 included).

## Features

- Monitor multiple GitHub repositories and release-monitoring.org projects for new releases
- Monitor RHEL 8/9/10 `kernel` packages via `cdn.redhat.com` (when entitled) with Hydra errata overlay — “RHEL shipped” signal
- Monitor Rocky `staging/rpms/kernel` branches (`r8`/`r9`/`r10` and `*-security`) — “ready to run `build-kernel.sh`” signal
- Get desktop notifications when new releases are detected
- View all monitored projects and their current releases in a preferences window
- Easy-to-use interface to add and remove projects
- Automatic checking every 30 minutes (configurable)
- Visual indicator icon changes when new releases are available

## Installation

1. Clone or download this repository:
```bash
git clone <repository-url>
cd gnome-release-monitor
```

2. Compile GSettings schemas and copy the extension:
```bash
glib-compile-schemas schemas/
mkdir -p ~/.local/share/gnome-shell/extensions
cp -r . ~/.local/share/gnome-shell/extensions/release-monitor@atomicrocketturtle.com
```

3. Restart GNOME Shell (press Alt+F2, type `r` and press Enter) or log out and log back in.

4. Enable the extension using GNOME Extensions app or:
```bash
gnome-extensions enable release-monitor@atomicrocketturtle.com
```

## Usage

1. Click on the extension icon in the top panel to open the preferences window.

2. Click the "Add" button in the top right to add a new project to monitor.

3. Choose a source:
   - **GitHub** — owner/organization and repository name
   - **release-monitoring.org** — project name
   - **RHEL Kernel (CDN / errata)** — RHEL major 8, 9, or 10
   - **Rocky Kernel (staging git)** — branch `r8`/`r9`/`r10` or `r8-security`/`r9-security`/`r10-security`

4. The extension will automatically check for new releases every 30 minutes and notify you when a new release is detected.

5. Click on a notification to open the release or advisory page.

6. To remove a project, click the "Remove" button next to it in the preferences window.

## Kernel dual-signal workflow (Rocky SB builders)

| Signal | Source | Meaning | Next step |
|--------|--------|---------|-----------|
| RHEL kernel | `cdn.redhat.com` BaseOS `primary.xml` (Hydra overlay) | Newest `kernel` NEVRA in the repo | Wait for Rocky staging import |
| Rocky staging git | `git.rockylinux.org/staging/rpms/kernel` tip | Staging branch updated | `build-kernel.sh rN-current` or `rN-security` |

**Security channels** (`r8-security`, `r9-security`, `r10-security`) are Rocky-owned (separate SB certs / koji tags). Do **not** use RHEL errata for those — watch the Rocky git branches only.

## RHEL kernel monitoring

Monitors track the newest `kernel` NEVRA for each RHEL major (`8` / `9` / `10`) on x86_64.

**CDN first** (when Connect / Renew PEMs are present): stream-scan BaseOS `primary.xml.gz` from `cdn.redhat.com`. That is what is actually installable and stays current when Hydra search lags. `repomd.xml` is checked every cycle; the large primary file is only re-downloaded when its href changes.

**Hydra overlay / fallback**: public KCS search (`https://access.redhat.com/hydra/rest/search/kcs`, RHSA/RHBA/RHEA). Used for the advisory URL and publication date when it has the same NEVRA, and as the only source when there is no entitlement. Hydra index lag is why CDN is preferred for the version.

Among matching `.el{major}` packages, the highest EVR wins — EUS streams such as `el9_4` stay below current-stream `el9_8` on kernel numbering.

Failed RHEL checks are shown in the report window (error text + last-checked date) instead of silently keeping stale data.

Settings **RHEL CDN Entitlement** (Connect / Renew) is what makes CDN NEVRA checks work. Without PEMs, monitors still run on Hydra alone.

### CDN entitlement (Connect / Renew)

Needed for up-to-date kernel NEVRAs. Hydra-only mode still works without it, but can lag the repo by days.

1. Install **Podman** if needed (`dnf install podman` / `apt install podman`).
2. Activate a [Red Hat Developer Subscription](https://developers.redhat.com/) (or other subscription with BaseOS content).
3. Open **Release Monitor → Settings**.
4. Under **RHEL CDN Entitlement**, enter your Red Hat username and password.
5. Click **Connect / Renew**.

The app stores credentials in **GNOME Keyring** (never in GSettings or `projects.json`), registers a durable Podman UBI9 consumer (`release-monitor-rhsm`), and installs PEMs under `~/.config/release-monitor/certs/`.

- **Automatically renew** (default on): when stored certs are missing or near expiry, the extension tries `refresh` then `renew` using Keyring credentials.
- **Disconnect / Forget**: unregisters the consumer, removes the container, deletes local PEMs, and clears Keyring credentials.

Do **not** use `UNREGISTER_AFTER=1` unless you only need a one-shot export. Unregistering deletes the Candlepin consumer; leftover PEMs then get HTTP 403 from `cdn.redhat.com` until you Connect / Renew again.

### Advanced: CLI export / manual paths

```bash
cd ~/src/gnome-release-monitor
./scripts/export-rhel-cdn-certs.sh setup     # register + copy PEMs (keeps consumer)
./scripts/export-rhel-cdn-certs.sh refresh   # refresh PEMs without password
./scripts/export-rhel-cdn-certs.sh disconnect
# Legacy one-shot unregister after export:
UNREGISTER_AFTER=1 ./scripts/export-rhel-cdn-certs.sh setup
```

Or set explicit PEM paths under **Settings → Advanced: manual certificate paths**.

**Never commit credentials.** Do not store the password in the repo, GSettings, or `projects.json`. If a password was pasted into chat or a ticket, rotate it.

### Certificate layout

```
~/.config/release-monitor/certs/
  <entitlement-id>.pem
  <entitlement-id>-key.pem
  redhat-uep.pem
```

## Rocky staging kernel monitoring

Monitors the tip commit on [staging/rpms/kernel](https://git.rockylinux.org/staging/rpms/kernel) via the public GitLab API:

| Branch | Typical `build-kernel.sh` target |
|--------|----------------------------------|
| `r8` / `r9` / `r10` | `r8-current` / `r9-current` / `r10-current` |
| `r8-security` / `r9-security` / `r10-security` | same name |

When the tip commit title contains `import kernel-…`, the monitor shows the parsed NEVRA; otherwise it shows the short commit SHA and subject.

### Why CentOS Stream is not monitored

CentOS Stream is a continuous preview of the *next* RHEL minor release. Stream kernel NEVRAs often diverge from the shipping RHEL z-stream, and Important/Critical security fixes frequently ship to RHEL first. For Rocky rebuilds of shipping RHEL kernels, RHEL Hydra errata + Rocky staging git are the accurate signals.

## Configuration

The list of monitored projects is stored in:
```
~/.config/release-monitor/projects.json
```

You can manually edit this file if needed, but it's recommended to use the preferences window.

Example RHEL kernel entry:

```json
{
  "source": "rhel-cdn",
  "major": "9",
  "arch": "x86_64",
  "package": "kernel",
  "owner": "rhel",
  "repo": "kernel-9",
  "projectName": "rhel-9/kernel",
  "lastRelease": null,
  "lastChecked": null
}
```

Example Rocky staging entry:

```json
{
  "source": "rocky-git",
  "branch": "r9-security",
  "owner": "rocky",
  "repo": "r9-security",
  "projectName": "rocky/r9-security",
  "lastRelease": null,
  "lastChecked": null
}
```

### Known Limitations

- **release-monitoring.org "Retrieved on" date**: The "Retrieved on (UTC)" date shown on the release-monitoring.org web interface is not exposed via their API v2. The extension uses the project's `updated_on` timestamp (when the project was last checked) as a fallback, which may not match the exact date when a specific version was first detected.
- **EUS/AUS/SAP content paths** are not selected as the “latest” kernel; rpmvercmp of the main `kernel` NEVRA keeps current-stream (e.g. `el9_8`) above EUS (`el9_4`).
- **RHEL “Published Date”** in the report is the Hydra errata date when Hydra has that NEVRA; otherwise it is the RPM `file` time from CDN `primary.xml`.
- **Podman** must be installed by the user for Connect / auto-renew; the extension does not install system packages.
- **Lookaside / koji readiness** is not polled; if staging git moves but sources are not on the Rocky staging CDN yet, `srpmproc fetch` in the builder toolkit will fail until they appear.

## Requirements

- GNOME Shell 45 or later
- Internet connection for checking releases
- RHEL kernel monitors use `cdn.redhat.com` when entitlement PEMs are installed, otherwise public Hydra errata search
- Optional CDN Connect / Renew still needs Podman, an active Red Hat subscription, and GNOME Keyring

## Troubleshooting

If the extension doesn't work:

1. Check if it's enabled: `gnome-extensions list`
2. Check for errors: `journalctl -f | grep -i "release-monitor"`
3. Make sure you have an internet connection
4. Verify the GitHub repository exists and has releases
5. For RHEL kernel issues: run `./test-rhel-kernels.js` (expect `method: cdn` when entitled, else `hydra`). Report rows show `lastError` when both CDN and Hydra fail.
6. For Rocky staging: run `./test-rocky-kernels.js` — expect `method: rocky-git`
7. On Wayland, after updating extension JS, prefer logout/login if disable/enable still runs old code

## Testing

### RHEL kernel fetch (CLI)

```bash
cd ~/src/gnome-release-monitor
./test-rhel-kernels.js               # RHEL 8, 9, and 10
./test-rhel-kernels.js 9             # one major
```

Successful checks print `method: cdn` (entitled) or `method: hydra` (no PEMs / CDN failed) and the newest current-stream `kernel` NEVRA.

### Rocky staging kernel fetch (CLI)

```bash
cd ~/src/gnome-release-monitor
./test-rocky-kernels.js
./test-rocky-kernels.js r9 r9-security
```

### Notification icon

To test the notification icon functionality:

1. Run the test script to simulate a new release:
   ```bash
   ./test-new-release.sh
   ```
2. Select a project from the list
3. The script will modify the project's stored release to an older version
4. Trigger a check by:
   - Clicking the reload button in the report window, OR
   - Waiting for the automatic check interval, OR
   - Restarting GNOME Shell (Alt+F2, type `r`)
5. The notification icon should change to indicate a new release is available
6. When you open the report window, the icon should return to normal
7. To restore the original state:
   ```bash
   ./restore-projects.sh
   ```

## Development

To modify the extension:

1. Make your changes to the source files
2. Recompile schemas if needed: `glib-compile-schemas schemas/`
3. Copy into `~/.local/share/gnome-shell/extensions/release-monitor@atomicrocketturtle.com/`
4. Restart GNOME Shell (Alt+F2, type `r`)

## License

This extension is provided as-is for personal use.
