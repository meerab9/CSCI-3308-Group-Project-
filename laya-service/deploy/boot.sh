#!/bin/bash
# Runs once, as root, on the Linode's first boot (cloud-init user data).
# deploy.sh fills in __REPO__, __BRANCH__, __DEPLOY_KEY_B64__ (a read-only
# GitHub deploy key for that one repo) and __ENV_B64__ (.env) before sending it.
#
# It clones the repo, starts laya-service/ with Docker Compose, and installs a
# timer that pulls the branch every 5 minutes and rebuilds when it changed, so
# a push to GitHub deploys the service. Logs: /var/log/laya-boot.log and
# `journalctl -u laya-update`.
exec > /var/log/laya-boot.log 2>&1
set -euxo pipefail

# No SSH is needed to see this log: until Caddy takes port 80 it is served at
# http://<ip>/__LOG_TOKEN__/boot.log (the token is in .secrets/log_token), and
# again if any step below fails.
LOGDIR=/srv/bootlog
install -d -m 755 "$LOGDIR/__LOG_TOKEN__"
: > "$LOGDIR/index.html"   # no directory listing at /
ln -sf /var/log/laya-boot.log "$LOGDIR/__LOG_TOKEN__/boot.log"
serve_log() { (cd "$LOGDIR" && setsid python3 -m http.server 80 >/dev/null 2>&1 &); }
stop_log() { pkill -f 'http.server 80' || true; sleep 1; }
trap 'rc=$?; if [ $rc -ne 0 ]; then echo "FAILED with exit code $rc"; stop_log; serve_log; fi' EXIT
serve_log

export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -yq docker.io docker-compose-v2 git
systemctl enable --now docker

# 2 GB swap as a safety margin while the model loads.
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# Read-only access to the one repo. GitHub's published host key, not trust-on-first-use.
install -d -m 700 /root/.ssh
set +x   # keep the deploy key and .env out of the log
echo '__DEPLOY_KEY_B64__' | base64 -d > /root/.ssh/laya_deploy
chmod 600 /root/.ssh/laya_deploy
set -x
echo 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' >> /root/.ssh/known_hosts
cat > /root/.ssh/config <<'EOF'
Host github.com
  IdentityFile /root/.ssh/laya_deploy
  IdentitiesOnly yes
EOF

APP=/opt/git-match-laya
git clone --depth 1 --branch '__BRANCH__' 'git@github.com:__REPO__.git' "$APP"
set +x
(umask 077; echo '__ENV_B64__' | base64 -d > "$APP/laya-service/.env")
set -x

# Pull-and-rebuild script, run now and every 5 minutes by a systemd timer.
cat > /usr/local/bin/laya-update <<'EOF'
#!/bin/bash
set -euo pipefail
cd /opt/git-match-laya
git fetch -q --depth 1 origin '__BRANCH__'
if [ "${1:-}" = "--force" ] || [ "$(git rev-parse HEAD)" != "$(git rev-parse FETCH_HEAD)" ]; then
  git reset -q --hard FETCH_HEAD
  cd laya-service
  docker compose up -d --build --remove-orphans
  docker image prune -f >/dev/null
  echo "deployed $(git rev-parse --short HEAD)"
fi
EOF
chmod 755 /usr/local/bin/laya-update

cat > /etc/systemd/system/laya-update.service <<'EOF'
[Unit]
Description=Pull git-match-laya and rebuild laya-service if it changed
After=docker.service network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/bin/laya-update
EOF
cat > /etc/systemd/system/laya-update.timer <<'EOF'
[Unit]
Description=Check for laya-service updates every 5 minutes
[Timer]
OnBootSec=5min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now laya-update.timer

stop_log   # Caddy needs port 80 for the certificate
/usr/local/bin/laya-update --force
echo "laya-service started"
