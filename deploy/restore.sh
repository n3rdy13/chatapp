#!/usr/bin/env bash
# Put a backup back. Everything is replaced by what's in the backup file; a copy of how
# things are now is saved first (in /var/lib/story/backups), so this can be undone.
# Run as root:  sudo bash /opt/story/deploy/restore.sh /root/story-20261206-030012-nightly.tgz
set -euo pipefail

FILE="${1:-}"
if [ -z "$FILE" ] || [ ! -f "$FILE" ]; then
  echo "Usage: sudo bash /opt/story/deploy/restore.sh <backup file>" >&2
  exit 1
fi

APP_DIR=/opt/story
DATA_DIR=/var/lib/story
DEST="$DATA_DIR/backups/$(basename "$FILE")"

mkdir -p "$DATA_DIR/backups"
if [ "$(realpath "$FILE")" != "$(realpath -m "$DEST")" ]; then cp "$FILE" "$DEST"; fi
chown -R story:story "$DATA_DIR"

echo "Stopping the app..."
systemctl stop story
# Runs as the app's own user, with the app's settings file.
runuser -u story -- bash -c 'set -a; . /etc/story.env; set +a; cd "$1/server" && node_modules/.bin/tsx src/restore.ts "$2"' _ "$APP_DIR" "$DEST" || {
  echo "The restore didn't work. Starting the app again unchanged." >&2
  systemctl start story
  exit 1
}
systemctl start story
echo "Done. The app is running again."
