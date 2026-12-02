# Putting Story on your server

This sets the app up on an Ubuntu server, at https://stories.drumcoach.guru.
- **Caddy** gets the https certificate automatically and renews it.
- The app runs as a background service, restarts by itself if it crashes, and starts again after a reboot.
- Your chats are kept in `/var/lib/story` and your settings in `/etc/story.env`.

Before you start, the subdomain's DNS A record must point at the server's IP address.

## First time

Log in to the server:

```
ssh root@167.71.158.60
```

**1. Make a key so the server can read the private GitHub repo**

```
ssh-keygen -t ed25519 -N '' -C story-server -f /root/.ssh/story_deploy && cat /root/.ssh/story_deploy.pub
```

Add the line it prints to GitHub: open https://github.com/n3rdy13/chatapp/settings/keys/new, title it `story-server`, paste the key, and leave **Allow write access** off.

**2. Download the app and run the setup**

```
GIT_SSH_COMMAND="ssh -i /root/.ssh/story_deploy -o StrictHostKeyChecking=accept-new" git clone git@github.com:n3rdy13/chatapp.git /opt/story
```

```
sudo bash /opt/story/deploy/setup.sh
```

At the end it prints your **setup key**.

**3. Add your OpenRouter key**

```
nano /etc/story.env
```

Fill in `OPENROUTER_API_KEY=` (and `ADULT_MODEL=` if you want adult chats), save with Ctrl+O, then Ctrl+X, and restart:

```
systemctl restart story
```

**4. Make your accounts**

Open https://stories.drumcoach.guru, tap **First time? Create an account**, and use the setup key. Do this once for each of you. A third account is refused.

On iPhone, tap Share, then **Add to Home Screen**.

## Updating later

```
sudo bash /opt/story/deploy/update.sh
```

## If something's wrong

| To | Run |
|---|---|
| See the app's log | `journalctl -u story -n 50` |
| See the https log | `journalctl -u caddy -n 50` |
| Restart the app | `systemctl restart story` |
| Check it's running | `systemctl status story` |

## Backups

Everything is in `/var/lib/story`. To copy it to your computer:

```
systemctl stop story && tar czf /root/story-backup.tgz -C /var/lib story && systemctl start story
```

```
scp root@167.71.158.60:/root/story-backup.tgz .
```

DigitalOcean's weekly droplet backups also cover it, if you have them turned on.
