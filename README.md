# Git Match

CSCI 3308 group project by **Git Matchers**

## Description

Our application is called “git match” with the aim to connect and create community among computer science students. Users will be able to make their own profile and attach their Github while also adding their own interests (outside and within a computer science lens). Our program will automatically look at their Github projects/profile and determine their strengths software wise to display on their profile. Users will have prompts to answer such as “Favorite programming language”, “How many languages do you know”, “What areas of computer science are you interested in?”, etc. Users will also be able to add basic identifiable information such as pronouns, if they are looking for friends or studying, etc (A large amount of this content can already be retrieved from their github accounts). We will refrain from things like profile pictures or contact information until they end up connecting and if they choose to share it.

Once a profile is created users will be able to see a list of other users and click to see if they think they will want to connect with this user. Users will be able to talk to other users one on one if they end up matching with each other (although we would want to connect more people together we find that this may be an issue within the limited scope of our project and may encourage more meaningful friendships and networks.) If so they will be able to send a preface messaging saying they want to connect and the other user will receive a notification and can either accept or reject (the original user who sent the message will not be able to know if they said yes or not). From there if users connect they can message each other and share ideas or study!

## Contributors

- Meera Bipin
- Wayne Chan
- Mailie Voraphankit
- Jessica Chhour
- Stryder Lafone Demarois
- Gaurav Joshi

## Technology Stack

| Layer | Technology |
|---|---|
| Front end | HTML (Handlebars), CSS, JavaScript |
| Back end | Node.js, Express |
| Database | PostgreSQL |
| Infrastructure & hosting | Docker (local), Render (deployed) |

## Deployed Application

https://git-match.onrender.com/discover

## Deploy with one command

Put your keys in one file (start from `deploy.env.example`; keep the filled-in
copy off GitHub, e.g. on a USB stick), then from the repo root:

```sh
./deploy.py /Volumes/USB/gitmatch.env            # deploy through the Render API
./deploy.py /Volumes/USB/gitmatch.env --github   # push this branch; Render deploys the push
./deploy.py /Volumes/USB/gitmatch.env --dry-run  # show what it would do
```

It finds the Render workspace, database and web service by name (creating
them on the first run), fills in the database settings and `BASE_URL`
itself, copies the file's settings to the service, deploys, and waits until
the site is live. Only python3 and git are needed.

## Run Locally

**Prerequisite:** [Docker](https://www.docker.com/products/docker-desktop/)

```bash
git clone https://github.com/meerab9/CSCI-3308-Group-Project-.git
cd CSCI-3308-Group-Project-/ProjectSourceCode
cp .env.example .env      # optional: only needed for Google/GitHub login or custom settings
docker compose up
```

Open <http://localhost:3000>. Stop with `Ctrl+C` or `docker compose down`.
Run the `docker compose` commands from inside `ProjectSourceCode`.

After pulling new changes, just run `docker compose up` again: the app adds any
new tables or columns to your existing local database when it starts, so you
keep your data. If something still looks broken, a full reset is
`docker compose down -v` (this deletes your local data), then `docker compose up`.

## Matching Algorithm

The Matches page (the first page after logging in) gives every other user a
0–100% score for how well they fit you, best match first. In short:

1. **Tech:** how many skills, project technologies and GitHub languages you share.
2. **Interests:** how many interests you share.
3. **GitHub:** how similar your mix of languages is across your public repos.
4. **Background:** a small bonus for the same school, major or location.

Rare overlaps count more than common ones (sharing Rust beats sharing Python),
and someone who wants only study partners isn't pushed toward someone who only
wants friends. Each card says why you matched, e.g. *"You both use Python"*.
Fill in your GitHub, skills and interests to get better matches.

**GitHub import:** sign up with GitHub, or press **Connect with GitHub** on
your profile, and GitMatch lists your public repos so you can add them as
projects in one click (their language and topics become the project's tech).

**GitHub-only people:** on Matches, **Add someone by GitHub** puts anyone on
GitMatch by their GitHub username, built from their public profile and repos,
even if they haven't joined. Everyone sees them (marked *Not on GitMatch yet*,
with a filter to show only them or only members). You can **Potentially
connect** (they get the request when they join) or **Pass**. Passes are saved,
and **People you passed** can undo them. When that person signs up with GitHub
or presses **Connect with GitHub**, they take over the profile, with every
request sent to it, and the senders are notified. They can remove it instead,
which stops anyone adding them again. Code: `src/lib/placeholders.js`.

Code: `ProjectSourceCode/src/lib/matching.js` (scoring) and `src/lib/github.js`
(public GitHub data, cached for a day). Both endpoints require login:

| Endpoint | Returns |
|---|---|
| `GET /api/matches` | Ranked matches with a `score` and `reasons` |
| `GET /api/matches/data` | The algorithm's raw input: `{ me, candidates }` |

## Run the Tests

```bash
cd ProjectSourceCode
npm install
npx mocha test/validation.spec.js
```

No Docker needed for this one, it's a pure function test. For the full, see
[ProjectSourceCode/test/README.md](ProjectSourceCode/test/README.md).
