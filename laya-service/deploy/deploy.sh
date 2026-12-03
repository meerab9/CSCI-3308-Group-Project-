#!/usr/bin/env bash
# Sets up the Laya service on a Linode. Run it once; after that, pushing to
# the repo's main branch is the deploy: the server pulls it within 5 minutes
# and rebuilds (see deploy/boot.sh).
#
#   ./deploy/deploy.sh             create the Linode if needed and install it
#   ./deploy/deploy.sh --rebuild   wipe and reinstall an existing Linode
#   ./deploy/deploy.sh --status    print the URL and health
#
# No SSH from this machine: deploy/boot.sh is sent as cloud-init user data and
# the server clones the repo itself with a read-only deploy key.
#
# Needs: linode-cli (logged in), gh (logged in, admin on the repo), curl,
# openssl, ssh-keygen, python3.
# Writes to laya-service/.secrets/ (gitignored): api_key, root_pass, deploy_key, log_token, url.
set -euo pipefail

cd "$(dirname "$0")/.."
export LINODE_CLI_SUPPRESS_VERSION_WARNING=1

LABEL="${LAYA_LINODE_LABEL:-laya-service}"
FIREWALL_LABEL="${LABEL}-fw"
REGION="${LAYA_REGION:-us-sea}"          # Seattle: closest to Render's Oregon region
TYPE="${LAYA_TYPE:-g6-standard-2}"       # 4 GB RAM / 2 CPU; the model needs ~2.5 GB
IMAGE="linode/ubuntu24.04"
SSH_PUBKEY="${SSH_PUBKEY:-$HOME/.ssh/id_ed25519.pub}"   # optional, for manual debugging
SECRETS=".secrets"
REPO="${LAYA_REPO:-Ovation-SWE/git-match-laya}"
BRANCH="${LAYA_BRANCH:-main}"

mkdir -p "$SECRETS" && chmod 700 "$SECRETS"

say() { printf '\n==> %s\n' "$*"; }
lin() { linode-cli "$@" --json; }
jget() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }

linode_id() { lin linodes list --label "$LABEL" | jget "d[0]['id'] if d else ''"; }
linode_ip() { lin linodes view "$1" | jget "d[0]['ipv4'][0]"; }

wait_healthy() {
  local url="$1" tries="${2:-120}"
  for _ in $(seq 1 "$tries"); do
    if curl -fsS --max-time 10 "$url/health" 2>/dev/null | grep -q '"model_loaded":true'; then
      return 0
    fi
    sleep 10
  done
  return 1
}

if [ "${1:-}" = "--status" ]; then
  ID="$(linode_id)"; [ -n "$ID" ] || { echo "No Linode named $LABEL."; exit 1; }
  URL="$(cat "$SECRETS/url" 2>/dev/null || echo "https://$(linode_ip "$ID")")"
  echo "Linode $LABEL ($ID): $URL"
  curl -fsS --max-time 10 "$URL/health" && echo || echo "health check failed"
  exit
fi

# --- secrets -----------------------------------------------------------------
[ -s "$SECRETS/api_key" ] || { openssl rand -hex 32 > "$SECRETS/api_key"; chmod 600 "$SECRETS/api_key"; }
[ -s "$SECRETS/log_token" ] || { openssl rand -hex 16 > "$SECRETS/log_token"; chmod 600 "$SECRETS/log_token"; }
[ -s "$SECRETS/root_pass" ] || { openssl rand -base64 33 | tr -d '\n' > "$SECRETS/root_pass"; chmod 600 "$SECRETS/root_pass"; }
# Read-only deploy key so the server can clone the private repo.
if [ ! -s "$SECRETS/deploy_key" ]; then
  ssh-keygen -q -t ed25519 -N "" -C "laya-service linode" -f "$SECRETS/deploy_key"
fi
if ! gh api "repos/$REPO/keys" -q '.[].key' | grep -qF "$(cut -d' ' -f1,2 "$SECRETS/deploy_key.pub")"; then
  say "Adding a read-only deploy key to $REPO"
  gh api "repos/$REPO/keys" -f title="laya-service linode" -f key="$(cat "$SECRETS/deploy_key.pub")" -F read_only=true >/dev/null
fi
KEY_ARGS=()
[ -f "$SSH_PUBKEY" ] && KEY_ARGS=(--authorized_keys "$(cat "$SSH_PUBKEY")")

# --- firewall: SSH + HTTP (certificate challenge) + HTTPS only -----------------
FW_ID="$(lin firewalls list | jget "next((f['id'] for f in d if f['label']=='$FIREWALL_LABEL'), '')")"
if [ -z "$FW_ID" ]; then
  say "Creating firewall $FIREWALL_LABEL"
  RULES='[{"label":"ssh","protocol":"TCP","ports":"22","action":"ACCEPT","addresses":{"ipv4":["0.0.0.0/0"],"ipv6":["::/0"]}},
          {"label":"http","protocol":"TCP","ports":"80","action":"ACCEPT","addresses":{"ipv4":["0.0.0.0/0"],"ipv6":["::/0"]}},
          {"label":"https","protocol":"TCP","ports":"443","action":"ACCEPT","addresses":{"ipv4":["0.0.0.0/0"],"ipv6":["::/0"]}}]'
  FW_ID="$(lin firewalls create --label "$FIREWALL_LABEL" \
    --rules.inbound_policy DROP --rules.outbound_policy ACCEPT \
    --rules.inbound "$RULES" | jget "d[0]['id']")"
fi

# --- the Linode needs to exist first: its IP decides the HTTPS hostname --------
ID="$(linode_id)"
INSTALL=""
if [ -z "$ID" ]; then
  say "Creating Linode $LABEL ($TYPE in $REGION)"
  # Created powered off; the rebuild below installs the OS with the boot script.
  ID="$(lin linodes create --label "$LABEL" --region "$REGION" --type "$TYPE" \
    --firewall_id "$FW_ID" --tags git-match --booted false | jget "d[0]['id']")"
  INSTALL=1
fi
[ "${1:-}" = "--rebuild" ] && INSTALL=1
IP="$(linode_ip "$ID")"
DOMAIN="$(lin networking ip-view "$IP" | jget "d[0]['rdns']")"
URL="https://$DOMAIN"
echo "$IP  $DOMAIN"
echo "$URL" > "$SECRETS/url"

if [ -z "$INSTALL" ]; then
  echo "Linode $LABEL already exists. It deploys $REPO@$BRANCH by itself within 5 minutes of a push."
  echo "To wipe and reinstall it: ./deploy/deploy.sh --rebuild"
  exit 0
fi

# --- user data: deploy/boot.sh with the repo, deploy key and .env filled in ----
ENV_B64="$(printf 'LAYA_API_KEY=%s\nLAYA_DOMAIN=%s\n' "$(cat "$SECRETS/api_key")" "$DOMAIN" | base64 | tr -d '\n')"
USER_DATA="$(REPO="$REPO" BRANCH="$BRANCH" ENV_B64="$ENV_B64" LOG_TOKEN="$(cat "$SECRETS/log_token")" \
  DEPLOY_KEY_B64="$(base64 < "$SECRETS/deploy_key" | tr -d '\n')" python3 - <<'EOF'
import os, base64, pathlib
script = pathlib.Path("deploy/boot.sh").read_text()
for name in ("REPO", "BRANCH", "ENV_B64", "DEPLOY_KEY_B64", "LOG_TOKEN"):
    script = script.replace(f"__{name}__", os.environ[name])
print(base64.b64encode(script.encode()).decode())
EOF
)"

say "Installing Ubuntu with the boot script (wipes the Linode's disk)"
lin linodes rebuild "$ID" --image "$IMAGE" --root_pass "$(cat "$SECRETS/root_pass")" \
  "${KEY_ARGS[@]}" --metadata.user_data "$USER_DATA" --booted true >/dev/null

until [ "$(lin linodes view "$ID" | jget "d[0]['status']")" = "running" ]; do sleep 5; done
echo "Booted. The server now installs Docker, clones $REPO, builds the service and downloads the model."
echo "Setup log (until it finishes, or if it fails): http://$IP/$(cat "$SECRETS/log_token")/boot.log"

say "Waiting for $URL/health (usually 10-15 minutes)"
if wait_healthy "$URL"; then
  echo "Ready: $URL"
else
  echo "Not ready yet (or this machine can't reach it). Check later with: ./deploy/deploy.sh --status"
  echo "Setup log: http://$IP/$(cat "$SECRETS/log_token")/boot.log (served while setting up or after a failure)"
fi
echo
echo "Set these on the git-match web service (Render > Environment):"
echo "  LAYA_URL=$URL"
echo "  LAYA_API_KEY=<contents of laya-service/$SECRETS/api_key>"
