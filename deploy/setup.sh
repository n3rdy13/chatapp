#!/usr/bin/env bash
# One-time setup of the Story app on a fresh Ubuntu server.
# Run as root:  sudo bash setup.sh
# Safe to run again: it skips what is already done and never overwrites your settings.
#
# Settings (optional, as environment variables):
#   DOMAIN   the web address          (default stories.drumcoach.guru)
#   BRANCH   the git branch to run    (default main)
set -euo pipefail

# The app can take several seconds to start on a small server; wait up to 30s.
wait_for_app() {
  for _ in $(seq 1 30); do
    curl -fsS http://127.0.0.1:8787/health >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}

DOMAIN="${DOMAIN:-stories.drumcoach.guru}"
BRANCH="${BRANCH:-main}"
REPO="git@github.com:n3rdy13/chatapp.git"
APP_DIR=/opt/story
DATA_DIR=/var/lib/story
ENV_FILE=/etc/story.env
KEY=/root/.ssh/story_deploy

say() { printf '\n\033[1;35m==> %s\033[0m\n' "$*"; }

if [ "$(id -u)" -ne 0 ]; then
  echo "Please run as root: sudo bash $0" >&2
  exit 1
fi

# ---- 1. A key that lets this server read the private GitHub repo ----
if [ ! -f "$KEY" ]; then
  say "Making a deploy key for GitHub"
  mkdir -p /root/.ssh && chmod 700 /root/.ssh
  ssh-keygen -t ed25519 -N '' -C "story-server" -f "$KEY" >/dev/null
fi
if ! grep -q "story_deploy" /root/.ssh/config 2>/dev/null; then
  cat >> /root/.ssh/config <<EOF

Host github.com
  IdentityFile $KEY
  IdentitiesOnly yes
EOF
  chmod 600 /root/.ssh/config
fi
ssh-keyscan -t ed25519 github.com >> /root/.ssh/known_hosts 2>/dev/null || true
sort -u -o /root/.ssh/known_hosts /root/.ssh/known_hosts

if ! git ls-remote "$REPO" >/dev/null 2>&1 && [ ! -d "$APP_DIR/.git" ]; then
  echo
  echo "This server can't read the GitHub repo yet. Add this key to it:"
  echo
  echo "  1. Open https://github.com/n3rdy13/chatapp/settings/keys/new"
  echo "  2. Title: story-server   Key: the line below   (leave 'Allow write access' off)"
  echo
  cat "$KEY.pub"
  echo
  echo "Then run this script again."
  exit 0
fi

# ---- 2. Software: Node.js 22, git, Caddy (web server with automatic https) ----
say "Installing software (this takes a few minutes the first time)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q ca-certificates curl gnupg git debian-keyring debian-archive-keyring apt-transport-https

if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y -q nodejs
fi

if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q
  apt-get install -y -q caddy
fi

# ---- 3. The app ----
say "Getting the app ($BRANCH)"
if [ ! -d "$APP_DIR/.git" ]; then
  git clone --branch "$BRANCH" "$REPO" "$APP_DIR"
else
  git -C "$APP_DIR" fetch origin "$BRANCH"
  git -C "$APP_DIR" checkout -B "$BRANCH" "origin/$BRANCH"
fi

say "Building"
(cd "$APP_DIR/web" && npm ci --no-audit --no-fund && npm run build)
(cd "$APP_DIR/server" && npm ci --no-audit --no-fund)

# ---- 4. Settings and data ----
id story >/dev/null 2>&1 || useradd --system --home "$DATA_DIR" --shell /usr/sbin/nologin story
mkdir -p "$DATA_DIR"
chown story:story "$DATA_DIR"
chmod 700 "$DATA_DIR"

if [ ! -f "$ENV_FILE" ]; then
  say "Writing settings to $ENV_FILE"
  cat > "$ENV_FILE" <<EOF
# Story app settings. After changing this file run:  systemctl restart story

# Used once to create the two accounts ("First time? Create an account").
SETUP_KEY=$(openssl rand -hex 12)

# The key and models below are easier to set in the app (Settings tab).
# Anything saved in the app wins over this file.

# Your OpenRouter key (https://openrouter.ai/keys). Without one, replies just echo you.
OPENROUTER_API_KEY=

# Model for normal chats (an OpenRouter model slug).
#DEFAULT_MODEL=anthropic/claude-sonnet-5.5

# Model for adult chats. Leave unset to keep adult chats off.
#ADULT_MODEL=

# Keys for online voices (also easier to add in the app).
#ELEVENLABS_API_KEY=
#VENICE_API_KEY=

PORT=8787
HOST=127.0.0.1
DATA_DIR=$DATA_DIR
EOF
fi
chown root:story "$ENV_FILE"
chmod 640 "$ENV_FILE"

# ---- 5. Keep it running ----
cat > /etc/systemd/system/story.service <<EOF
[Unit]
Description=Story app server
After=network-online.target
Wants=network-online.target

[Service]
User=story
Group=story
WorkingDirectory=$APP_DIR/server
EnvironmentFile=$ENV_FILE
ExecStart=$APP_DIR/server/node_modules/.bin/tsx src/index.ts
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$DATA_DIR
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable story >/dev/null
systemctl restart story

# ---- 6. https in front of it ----
say "Setting up https for $DOMAIN"
# HTTP/3 is off: on the iPhone app it left the connection stuck after a video or voice reply,
# and the screens went blank until you switched apps. HTTP/1.1 and HTTP/2 work fine.
cat > /etc/caddy/Caddyfile <<EOF
{
	servers {
		protocols h1 h2
	}
}

$DOMAIN {
	encode gzip
	reverse_proxy 127.0.0.1:8787 {
		# Replies stream in as they're written; send each piece straight on.
		flush_interval -1
	}
}
EOF
systemctl enable caddy >/dev/null
systemctl reload caddy 2>/dev/null || systemctl restart caddy

# If the firewall is on, make sure web traffic gets through.
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
fi

# ---- 7. Check ----
echo "Waiting for the app to start..."
if wait_for_app; then
  say "Done! Open https://$DOMAIN"
  echo "The first visit can take up to a minute while the certificate is issued."
  echo
  echo "Your setup key (for creating the two accounts):"
  grep '^SETUP_KEY=' "$ENV_FILE" | cut -d= -f2
  echo
  if ! grep -q '^OPENROUTER_API_KEY=.\+' "$ENV_FILE"; then
    echo "Next: sign in and add your OpenRouter key in the app's Settings tab."
  fi
else
  echo "The app didn't start. See what went wrong with:  journalctl -u story -n 50" >&2
  exit 1
fi
