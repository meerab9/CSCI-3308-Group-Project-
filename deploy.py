#!/usr/bin/env python3
"""Deploy GitMatch to Render using the project's own .env file.

    ./deploy.py             deploy through the Render API
    ./deploy.py --github    push this branch to GitHub; Render deploys the push
    ./deploy.py --dry-run   show what would happen, change nothing

It reads ProjectSourceCode/.env, the same file the app uses locally (give
another path as an argument to use a different one). Besides the app's keys
it can hold RENDER_API_KEY (not needed if `render login` was run here), and
RENDER_WORKSPACE when the account has several workspaces.

Everything else is worked out here: the Render database and web service are
found by name (and created on the first run), the database settings come from
Render (the file's local POSTGRES_* values are ignored), and BASE_URL becomes
the service's own URL. The app settings are copied to the service, then it
deploys and waits until the site answers.

Needs python3 and git; --github also needs push access to the repo.
Nothing from the .env file is printed, only the names of the keys.
"""
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

API = "https://api.render.com/v1"
ROOT = Path(__file__).resolve().parent
DEFAULT_SERVICE = "git-match"
REGION = "oregon"

# Settings the app reads (ProjectSourceCode/.env.example). Only these are
# copied to Render; deploy settings (RENDER_*) and local-only ones are not.
APP_KEYS = [
    "SESSION_SECRET", "BASE_URL",
    "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET",
    "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET",
    "GITHUB_TOKEN", "LAYA_URL", "LAYA_API_KEY", "LAYA_TIMEOUT_MS",
]
FAILED = {"build_failed", "update_failed", "pre_deploy_failed", "canceled", "deactivated"}


def say(msg):
    print(f"==> {msg}", flush=True)


def die(msg):
    print(f"error: {msg}", file=sys.stderr)
    sys.exit(1)


def read_env(path):
    """KEY=VALUE lines; quotes, comments, blank lines and `export ` are allowed."""
    values = {}
    for line in Path(path).read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        line = re.sub(r"^export\s+", "", line)
        key, sep, value = line.partition("=")
        if not sep:
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
            value = value[1:-1]
        elif " #" in value:
            value = value.split(" #", 1)[0].rstrip()
        values[key.strip()] = value
    return values


def render_cli_key():
    """The key `render login` saved, if the Render CLI is set up on this machine."""
    cfg = Path.home() / ".render" / "cli.yaml"
    if cfg.exists():
        m = re.search(r"^\s+key:\s*(\S+)", cfg.read_text(), re.M)
        if m:
            return m.group(1).strip("'\"")
    return ""


class Render:
    def __init__(self, key, dry_run):
        self.key = key
        self.dry_run = dry_run

    def call(self, method, path, body=None, write=False):
        if write and self.dry_run:
            return None
        req = urllib.request.Request(
            API + path, method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Authorization": f"Bearer {self.key}", "Accept": "application/json",
                     "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=30) as res:
                raw = res.read()
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as err:
            detail = err.read().decode(errors="replace")[:300]
            if err.code == 401:
                die("Render rejected RENDER_API_KEY. Make a new one at "
                    "https://dashboard.render.com/u/settings#api-keys")
            die(f"Render {method} {path.split('?')[0]} failed ({err.code}): {detail}")
        except urllib.error.URLError as err:
            die(f"Couldn't reach Render: {err.reason}")

    def items(self, path, kind):
        return [x.get(kind, x) for x in self.call("GET", path) or []]


def git(*args):
    return subprocess.run(["git", "-C", str(ROOT), *args], check=True,
                          capture_output=True, text=True).stdout.strip()


def github_repo():
    url = git("remote", "get-url", "origin")
    m = re.search(r"github\.com[:/]([^/]+/[^/]+?)(?:\.git)?/?$", url)
    if not m:
        die(f"origin is not a GitHub repo: {url}")
    return f"https://github.com/{m.group(1)}"


def pick_workspace(r, wanted):
    owners = r.items("/owners?limit=50", "owner")
    if wanted:
        for o in owners:
            if wanted in (o["id"], o["name"]):
                return o
        die(f"No Render workspace named {wanted!r}. You have: " + ", ".join(o["name"] for o in owners))
    if len(owners) == 1:
        return owners[0]
    die("This Render account has several workspaces; add RENDER_WORKSPACE=<name> to the .env file. "
        "You have: " + ", ".join(o["name"] for o in owners))


def ensure_database(r, owner, name):
    q = urllib.parse.urlencode({"name": name, "ownerId": owner["id"], "limit": 20})
    found = [p for p in r.items(f"/postgres?{q}", "postgres") if p["name"] == name]
    if found:
        db = found[0]
        say(f"Database {name} ({db['id']})")
    else:
        say(f"Creating database {name} (free plan, {REGION})")
        if r.dry_run:
            return None
        db = r.call("POST", "/postgres", {
            "name": name, "ownerId": owner["id"], "plan": "free", "region": REGION,
            "version": "16", "databaseName": "users_db", "databaseUser": "gitmatch",
        }, write=True)
        db = db.get("postgres", db)
    while db.get("status") not in (None, "available"):
        time.sleep(10)
        db = r.call("GET", f"/postgres/{db['id']}")
    return db


def database_settings(r, db):
    info = r.call("GET", f"/postgres/{db['id']}/connection-info")
    u = urllib.parse.urlparse(info["internalConnectionString"])
    return {
        "POSTGRES_HOST": u.hostname, "POSTGRES_PORT": str(u.port or 5432),
        "POSTGRES_USER": urllib.parse.unquote(u.username or ""),
        "POSTGRES_PASSWORD": info["password"],
        "POSTGRES_DB": u.path.lstrip("/"),
    }


def ensure_service(r, owner, name, repo, branch):
    q = urllib.parse.urlencode({"name": name, "ownerId": owner["id"], "limit": 20})
    found = [s for s in r.items(f"/services?{q}", "service") if s["name"] == name]
    if found:
        svc = found[0]
        say(f"Service {name} ({svc['id']}) deploys {svc.get('repo')}@{svc.get('branch')}")
        if svc.get("repo", "").rstrip("/").lower() != repo.lower():
            die(f"{name} on Render deploys {svc.get('repo')}, but this checkout is {repo}. "
                "Set RENDER_SERVICE to another name to make a separate service.")
        if svc.get("branch") != branch:
            die(f"{name} on Render deploys the {svc.get('branch')} branch, but you're on {branch}. "
                f"Check out {svc.get('branch')} first.")
        return svc, False
    say(f"Creating web service {name} from {repo}@{branch}")
    if r.dry_run:
        return None, True
    res = r.call("POST", "/services", {
        "type": "web_service", "name": name, "ownerId": owner["id"],
        "repo": repo, "branch": branch, "rootDir": "ProjectSourceCode", "autoDeploy": "yes",
        "serviceDetails": {
            "runtime": "node", "plan": "free", "region": REGION,
            "envSpecificDetails": {"buildCommand": "npm install", "startCommand": "node src/index.js"},
        },
        "envVars": [{"key": "NODE_VERSION", "value": "22"}],
    }, write=True)
    return res.get("service", res), True


def wait_for_deploy(r, svc, deploy_id):
    """Waits for one deploy to go live."""
    start = time.time()
    last = None
    while time.time() - start < 20 * 60:
        d = r.call("GET", f"/services/{svc['id']}/deploys/{deploy_id}")
        if d:
            if d["status"] != last:
                print(f"    {d['status']}", flush=True)
                last = d["status"]
            if d["status"] == "live":
                return
            if d["status"] in FAILED:
                die(f"Deploy {d['id']} ended as {d['status']}. Logs: "
                    f"https://dashboard.render.com/web/{svc['id']}/deploys/{d['id']}")
        time.sleep(10)
    die("Still not live after 20 minutes; check the Render dashboard.")


def main():
    args = sys.argv[1:]
    flags = {a for a in args if a.startswith("--")}
    files = [a for a in args if not a.startswith("--")]
    if len(files) > 1 or flags - {"--github", "--dry-run"}:
        print(__doc__)
        sys.exit(2)
    env_path = Path(files[0]).expanduser() if files else ROOT / "ProjectSourceCode" / ".env"
    if not env_path.is_file():
        die(f"No such file: {env_path}. Copy your .env there (start from ProjectSourceCode/.env.example).")
    via_github = "--github" in flags
    dry_run = "--dry-run" in flags
    env = read_env(env_path)

    key = env.get("RENDER_API_KEY") or os.environ.get("RENDER_API_KEY") or render_cli_key()
    if not key:
        die("Add RENDER_API_KEY=<key> to the .env file "
            "(make one at https://dashboard.render.com/u/settings#api-keys).")
    if not env.get("SESSION_SECRET") or env["SESSION_SECRET"] == "change me":
        die("Set SESSION_SECRET in the .env file to a long random string (e.g. `openssl rand -hex 32`).")
    r = Render(key, dry_run)
    name = env.get("RENDER_SERVICE") or DEFAULT_SERVICE
    repo, branch = github_repo(), git("rev-parse", "--abbrev-ref", "HEAD")
    if dry_run:
        say("Dry run: nothing will be changed")

    owner = pick_workspace(r, env.get("RENDER_WORKSPACE"))
    say(f"Workspace {owner['name']}")

    if via_github and git("status", "--porcelain", "--untracked-files=no"):
        die("You have uncommitted changes. Commit them first; --github deploys what is pushed.")

    db = ensure_database(r, owner, env.get("RENDER_DATABASE") or f"{name}-db")
    svc, created = ensure_service(r, owner, name, repo, branch)

    # The environment: the file's app settings, the database, and BASE_URL.
    values = {k: env[k] for k in APP_KEYS if env.get(k)}
    if db:
        values.update(database_settings(r, db))
    url = svc and (svc.get("serviceDetails") or {}).get("url")
    if url and (not values.get("BASE_URL") or "localhost" in values["BASE_URL"]):
        values["BASE_URL"] = url
    unknown = sorted(k for k in env if k not in APP_KEYS and not k.startswith(("RENDER_", "POSTGRES_"))
                     and k not in ("NODE_ENV", "PORT"))
    if unknown:
        print(f"    (not copied, the app doesn't read them: {', '.join(unknown)})")
    say("Setting " + ", ".join(sorted(values)) if values else "No settings to copy")
    if svc and not dry_run:
        for k, v in sorted(values.items()):
            r.call("PUT", f"/services/{svc['id']}/env-vars/{urllib.parse.quote(k)}", {"value": v}, write=True)

    if dry_run:
        if via_github:
            say(f"Would push {branch} to {repo} and wait for Render to deploy it")
        say("Dry run finished")
        return
    if via_github:
        # Settings are in place before the push, so the deploy it starts uses them.
        remote = git("ls-remote", "origin", f"refs/heads/{branch}").split("\t")[0]
        commit = git("rev-parse", "HEAD")
        say(f"Pushing {branch} to {repo}")
        subprocess.run(["git", "-C", str(ROOT), "push", "origin", branch], check=True)
        # Render auto-deploys a push only when it changes files under the
        # service's root folder (ProjectSourceCode/), so wait a minute for that
        # deploy and start one ourselves if it doesn't come.
        started = None
        if remote != commit and svc.get("autoDeploy", "yes") == "yes":
            for _ in range(12):
                time.sleep(5)
                started = next((x for x in r.items(f"/services/{svc['id']}/deploys?limit=5", "deploy")
                                if (x.get("commit") or {}).get("id") == commit), None)
                if started:
                    break
        if started:
            say(f"Render is deploying {commit[:7]} from the push")
        else:
            say(f"Deploying {commit[:7]}")
            started = r.call("POST", f"/services/{svc['id']}/deploys", {"commitId": commit}, write=True)
        wait_for_deploy(r, svc, deploy_id=started["id"])
    else:
        say(f"Deploying the newest commit on {branch} that GitHub has (to send local commits too, use --github)")
        d = r.call("POST", f"/services/{svc['id']}/deploys", {}, write=True)
        wait_for_deploy(r, svc, deploy_id=d["id"])

    url = url or r.call("GET", f"/services/{svc['id']}")["serviceDetails"]["url"]
    try:
        code = urllib.request.urlopen(url + "/login", timeout=60).status
    except Exception as err:  # noqa: BLE001 - just a final check
        code = err
    say(f"Live: {url}  (login page: {code})")
    if env.get("GITHUB_CLIENT_ID"):
        print(f"    GitHub sign-in needs this callback URL on the OAuth app: {url}/auth/github/callback")


if __name__ == "__main__":
    main()
