#!/bin/bash
# Restore projects.json from backup (created by test-new-release.sh)

CONFIG_FILE="$HOME/.config/release-monitor/projects.json"
BACKUP_FILE="$HOME/.config/release-monitor/projects.json.backup"

if [ ! -f "$BACKUP_FILE" ]; then
    echo "Error: Backup file not found: $BACKUP_FILE"
    echo "No backup was created by test-new-release.sh"
    exit 1
fi

echo "Restoring projects.json from backup..."
cp "$BACKUP_FILE" "$CONFIG_FILE"
echo "✓ Restored projects.json"
echo ""
echo "The extension will now use the original release versions."

