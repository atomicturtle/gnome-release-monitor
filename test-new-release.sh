#!/bin/bash
# Test script to simulate a new release for testing the notification icon
# This script temporarily modifies a project's lastRelease to an older version,
# which will trigger a "new release" notification on the next check.

CONFIG_FILE="$HOME/.config/release-monitor/projects.json"
BACKUP_FILE="$HOME/.config/release-monitor/projects.json.backup"

# Check if config file exists
if [ ! -f "$CONFIG_FILE" ]; then
    echo "Error: Config file not found: $CONFIG_FILE"
    echo "Please add at least one project to monitor first."
    exit 1
fi

# Check if jq is available before touching the backup
if ! command -v jq &> /dev/null; then
    echo "Error: jq is required but not installed."
    echo "Install it with: sudo dnf install jq"
    exit 1
fi

# Get the first project from the config
PROJECT_COUNT=$(jq '. | length' "$CONFIG_FILE")
if [ "$PROJECT_COUNT" -eq 0 ]; then
    echo "Error: No projects found in config file."
    exit 1
fi

echo "Found $PROJECT_COUNT project(s) in config."
echo ""
echo "Available projects:"
jq -r 'to_entries | .[] | "\(.key + 1). \(.value.owner // .value.projectName // "unknown")/\(.value.repo // "") (\(.value.source // "github"))"' "$CONFIG_FILE"
echo ""

# Check if project number was provided as argument
if [ -n "$1" ]; then
    PROJECT_NUM="$1"
else
    read -p "Enter project number (1-$PROJECT_COUNT): " PROJECT_NUM
fi

if ! [[ "$PROJECT_NUM" =~ ^[0-9]+$ ]] || [ "$PROJECT_NUM" -lt 1 ] || [ "$PROJECT_NUM" -gt "$PROJECT_COUNT" ]; then
    echo "Invalid project number: $PROJECT_NUM"
    echo "Please provide a number between 1 and $PROJECT_COUNT"
    exit 1
fi

# Back up only after validation, and never replace an existing backup.
# A second run would otherwise save the already-modified config.
if [ -f "$BACKUP_FILE" ]; then
    echo "Error: Backup already exists: $BACKUP_FILE"
    echo "Run ./restore-projects.sh before simulating another release."
    exit 1
fi

echo "Creating backup of projects.json..."
cp "$CONFIG_FILE" "$BACKUP_FILE"

PROJECT_INDEX=$((PROJECT_NUM - 1))

# Get current release info
CURRENT_RELEASE=$(jq -r ".[$PROJECT_INDEX].lastRelease.tag_name // .[$PROJECT_INDEX].lastRelease.version // .[$PROJECT_INDEX].lastRelease.name // \"unknown\"" "$CONFIG_FILE")
PROJECT_NAME=$(jq -r ".[$PROJECT_INDEX].owner // .[$PROJECT_INDEX].projectName // \"unknown\"" "$CONFIG_FILE")

echo ""
echo "Selected project: $PROJECT_NAME"
echo "Current release: $CURRENT_RELEASE"
echo ""

# Create a fake older version
if [[ "$CURRENT_RELEASE" =~ ^v?([0-9]+)\.([0-9]+)\.([0-9]+) ]]; then
    # Extract version numbers
    MAJOR="${BASH_REMATCH[1]}"
    MINOR="${BASH_REMATCH[2]}"
    PATCH="${BASH_REMATCH[3]}"
    
    # Decrement patch version (or minor if patch is 0)
    if [ "$PATCH" -gt 0 ]; then
        NEW_PATCH=$((PATCH - 1))
        OLD_VERSION="${MAJOR}.${MINOR}.${NEW_PATCH}"
    else
        NEW_MINOR=$((MINOR - 1))
        OLD_VERSION="${MAJOR}.${NEW_MINOR}.0"
    fi
    
    # Preserve 'v' prefix if present
    if [[ "$CURRENT_RELEASE" =~ ^v ]]; then
        OLD_VERSION="v${OLD_VERSION}"
    fi
else
    # If version format is unexpected, just add "-old" suffix
    OLD_VERSION="${CURRENT_RELEASE}-old"
fi

echo "Simulating new release by setting lastRelease to: $OLD_VERSION"
echo ""

# Modify the JSON to set an older version
jq ".[$PROJECT_INDEX].lastRelease.tag_name = \"$OLD_VERSION\" | .[$PROJECT_INDEX].lastRelease.version = \"$OLD_VERSION\" | .[$PROJECT_INDEX].lastRelease.name = \"$OLD_VERSION\"" "$CONFIG_FILE" > "${CONFIG_FILE}.tmp" && mv "${CONFIG_FILE}.tmp" "$CONFIG_FILE"

echo "✓ Modified projects.json"
echo ""
echo "The extension will now detect a 'new release' on the next check."
echo ""
echo "To test:"
echo "1. Click the reload button in the report window, OR"
echo "2. Wait for the automatic check interval (default: 30 minutes), OR"
echo "3. Restart GNOME Shell (Alt+F2, type 'r') to trigger an immediate check"
echo ""
echo "To restore the original state, run:"
echo "  ./restore-projects.sh"
echo ""
if [ -z "$1" ]; then
    read -p "Press Enter to continue (or Ctrl+C to restore backup now)..."
fi

