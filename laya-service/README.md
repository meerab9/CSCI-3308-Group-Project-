# Laya service

A small HTTP API around [Laya](https://github.com/NandhaKishorM/laya), the
open-source decision model, that git-match calls for four things:

| # | What | Endpoint | Used by |
|---|---|---|---|
| 1 | Screen connection-request intros | `POST /v1/screen` | `src/routes/connections.js` |
| 2 | Screen chat messages | `POST /v1/screen` | `src/routes/messages.js` |
| 3 | Sort free-text interests into CS areas | `POST /v1/interest-areas` | `src/routes/matches.js` → `src/lib/matching.js` |
| 4 | Sort projects (incl. imported GitHub repos) into CS areas | `POST /v1/project-areas` | same as 3 |

It runs on its own Linode, separate from the git-match web service. The app
only talks to it through `ProjectSourceCode/src/lib/laya.js`, and only when
`LAYA_URL` and `LAYA_API_KEY` are set. Without them, or when this service is
down or slow (over 2.5 s), the app behaves exactly as it did before.

## What each decision does

- **Screening** returns `allow`, `review` or `block`. `block` stops the
  message and tells the sender to reword it; `review` sends it but records it
  in the `laya_flags` table; `allow` does nothing. Blocking needs the model to
  be very sure (a label at 90%+ and a high severity score), so mistakes lean
  toward `review`. Thresholds are environment variables in `app/decisions.py`.
- **CS areas**: each interest and project gets one of a fixed list of areas
  (`AREAS` in `app/decisions.py`), or none. They're stored in `laya_areas` and
  added to the person's interests for matching, so "neural nets" and
  "deep learning" both count as "machine learning". Profiles are classified in
  the background when Matches loads, and again whenever their interests or
  projects change.

Laya's own docs note that large hosted models beat it on benchmarks it wasn't
tuned for. Check `laya_flags` against real messages before relying on `block`.

## API

All `/v1` routes need `Authorization: Bearer <LAYA_API_KEY>`.

```bash
curl -s $LAYA_URL/health
curl -s $LAYA_URL/v1/screen -H "Authorization: Bearer $LAYA_API_KEY" \
  -H 'Content-Type: application/json' -d '{"text":"Want to study for the midterm?"}'
# {"verdict":"allow","flagged":[],"labels":{...},"severity":0.1}

curl -s $LAYA_URL/v1/interest-areas -H "Authorization: Bearer $LAYA_API_KEY" \
  -H 'Content-Type: application/json' -d '{"items":["neural nets","hiking"]}'
# {"results":[{"item":"neural nets","area":"machine learning",...},{"item":"hiking","area":null,...}]}
```

## Deploy

Pushing to `main` of this repo is the deploy: the Linode checks every 5
minutes and rebuilds when `main` changed. The git-match web service on Render
deploys from the same push.

One-time setup (or to start over):

```bash
./deploy/deploy.sh             # creates and installs the Linode if it doesn't exist
./deploy/deploy.sh --rebuild   # wipe and reinstall it
./deploy/deploy.sh --status    # URL and health
```

Needs `linode-cli` and `gh` logged in. It never SSHes in: `deploy/boot.sh`
goes to the Linode as cloud-init user data, and the server clones this repo
with a read-only deploy key. It creates:

- a `g6-standard-2` Linode (4 GB, 2 CPU, $24/month) named `laya-service` in `us-sea`
- a firewall `laya-service-fw` allowing only ports 22, 80 and 443
- HTTPS through Caddy, with a Let's Encrypt certificate for the Linode's
  `*.ip.linodeusercontent.com` name
- a read-only deploy key on this repo, titled "laya-service linode"

The API key, root password, deploy key and URL are saved in
`laya-service/.secrets/` (gitignored). Set `LAYA_URL` and `LAYA_API_KEY` on the
git-match web service. On the server, setup logs to `/var/log/laya-boot.log`
and updates to `journalctl -u laya-update`.

To remove everything: `linode-cli linodes delete <id>`,
`linode-cli firewalls delete <id>` (ids from `linode-cli linodes list`), and the
deploy key under the repo's Settings > Deploy keys.

## Tests

`python tests/test_decisions.py` checks the decision rules without the model.
The app side is tested in `ProjectSourceCode/test/laya.spec.js` against a fake service.
