#!/usr/bin/env bash
# Pull the latest code, rebuild, and restart. Your settings and chats are kept.
# Run as root:  sudo bash /opt/story/deploy/update.sh
set -euo pipefail

# The app can take several seconds to start on a small server; wait up to 30s.
wait_for_app() {
  for _ in $(seq 1 30); do
    curl -fsS http://127.0.0.1:8787/health >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}

APP_DIR=/opt/story
BRANCH="${BRANCH:-$(git -C "$APP_DIR" rev-parse --abbrev-ref HEAD)}"

cd "$APP_DIR"
git fetch origin "$BRANCH"
git checkout -B "$BRANCH" "origin/$BRANCH"
(cd web && npm ci --no-audit --no-fund && npm run build)
(cd server && npm ci --no-audit --no-fund)
systemctl restart story

echo "Waiting for the app to start..."
if wait_for_app; then
  echo "Updated to $(git log -1 --format='%h %s')"
else
  echo "The app didn't start. See:  journalctl -u story -n 50" >&2
  exit 1
fi
