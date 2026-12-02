#!/usr/bin/env bash
# Pull the latest code, rebuild, and restart. Your settings and chats are kept.
# Run as root:  sudo bash /opt/story/deploy/update.sh
set -euo pipefail

APP_DIR=/opt/story
BRANCH="${BRANCH:-$(git -C "$APP_DIR" rev-parse --abbrev-ref HEAD)}"

cd "$APP_DIR"
git fetch origin "$BRANCH"
git checkout -B "$BRANCH" "origin/$BRANCH"
(cd web && npm ci --no-audit --no-fund && npm run build)
(cd server && npm ci --no-audit --no-fund)
systemctl restart story

sleep 3
if curl -fsS http://127.0.0.1:8787/health >/dev/null; then
  echo "Updated to $(git log -1 --format='%h %s')"
else
  echo "The app didn't start. See:  journalctl -u story -n 50" >&2
  exit 1
fi
