# Release Monitor

A GNOME Shell extension that watches projects for new releases and notifies you when one is available.

Supports GNOME Shell 45–51.

## Features

- Watch several projects at once
- Desktop notification when a new release is detected
- Panel icon that changes when something new is waiting
- List of current releases in the report window
- Add and remove projects from the preferences window
- Check interval defaults to 30 minutes and can be changed

## Installation

### RPM

Rocky Linux 10, Fedora 44, and Fedora 45. The package is in the Atomic testing channel. Run the installer as root, then install the RPM with that channel enabled:

```bash
wget -q -O - https://updates.atomicorp.com/installers/atomic | sh
dnf install --enablerepo=atomic-testing gnome-release-monitor
```

Log out and back in, then enable the extension:

```bash
gnome-extensions enable release-monitor@atomicrocketturtle.com
```

### From a git checkout

```bash
git clone https://github.com/atomicturtle/gnome-release-monitor.git
cd gnome-release-monitor
glib-compile-schemas schemas/
mkdir -p ~/.local/share/gnome-shell/extensions
cp -a . ~/.local/share/gnome-shell/extensions/release-monitor@atomicrocketturtle.com
gnome-extensions enable release-monitor@atomicrocketturtle.com
```

On Wayland, log out and back in after updating the extension files. Disable and enable is not always enough.

## Usage

1. Click the panel icon to open the report.
2. Open preferences and click **Add**.
3. Choose a source and enter the project.
4. The extension checks on its own and notifies you when a release is newer than the last one it stored.
5. Click a notification to open the release page.
6. Click **Remove** next to a project to stop watching it.

The project list is stored in `~/.config/release-monitor/projects.json`. Use the preferences window to change it.

## Requirements

- GNOME Shell 45 or later
- An internet connection

## Troubleshooting

1. Confirm it is enabled: `gnome-extensions list`
2. Watch for errors: `journalctl -f | grep -i release-monitor`
3. Confirm the machine can reach the network
4. Confirm the project exists and has a release

## License

This extension is provided as-is for personal use.
