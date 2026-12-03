// Matches page: loads ranked matches from /api/matches (scored in
// src/lib/matching.js) and renders one card per person, best match first.
// All user text is inserted with textContent, never innerHTML.
//
// Also: GitHub-only people (added by GitHub username before they joined; see
// src/lib/placeholders.js) get a "Not on GitMatch yet" badge and a
// "Potentially connect" button, a second filter splits them from members,
// Pass is saved on the server (with Undo), and unread notifications show on top.

const matchList = document.getElementById("matchList");
const matchedOn = document.getElementById("matchedOn");
const emptyState = document.getElementById("emptyState");
const modalEl = document.getElementById("connectionModal");
const connectionModal = window.bootstrap ? new bootstrap.Modal(modalEl) : null;
const passesModalEl = document.getElementById("passesModal");
const passesModal = window.bootstrap ? new bootstrap.Modal(passesModalEl) : null;

const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const LOOKING_FOR_LABELS = { study: "Study partner", friends: "Friends", both: "Study + friends" };

let activeFilter = "all";   // what they're looking for
let activeSource = "all";   // all | joined | github

// ---------- small DOM helpers ----------

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
}

function icon(name) {
    return el("i", `bi ${name}`);
}

function withIcon(tag, className, iconName, text) {
    const node = el(tag, className);
    node.append(icon(iconName), document.createTextNode(text));
    return node;
}

function githubLogin(value) {
    const v = (value || "").trim().replace(/^https?:\/\/(www\.)?github\.com\//i, "").replace(/^@/, "").replace(/\/+$/, "");
    return GITHUB_LOGIN.test(v) ? v : null;
}

function initials(name) {
    return name.split(/[\s_.-]+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join("") || "?";
}

// ---------- card pieces ----------

function avatar(match, displayName) {
    const fallback = () => el("div", "match-avatar initials", initials(displayName));
    const login = githubLogin(match.github);
    const src = match.profile_picture || (login ? `https://github.com/${login}.png?size=144` : null);
    if (!src) return fallback();

    const img = el("img", "match-avatar");
    img.src = src;
    img.alt = "";
    img.loading = "lazy";
    img.addEventListener("error", () => img.replaceWith(fallback()), { once: true });
    return img;
}

function scoreRing(score) {
    const ring = el("div", "match-score");
    ring.style.setProperty("--pct", score);
    ring.setAttribute("role", "img");
    ring.setAttribute("aria-label", `${score}% match`);
    const label = el("span", "", `${score}%`);
    label.appendChild(el("small", "", "match"));
    ring.appendChild(label);
    return ring;
}

// A labeled row of tags; tags that are shared with you are highlighted first.
function tagRow(label, items, sharedItems = []) {
    if (!items || !items.length) return null;
    const shared = new Set(sharedItems.map(s => s.toLowerCase()));
    const sorted = [...items].sort((a, b) => shared.has(b.toLowerCase()) - shared.has(a.toLowerCase()));

    const row = el("div", "match-row");
    row.appendChild(el("span", "match-row-label", label));
    sorted.slice(0, 8).forEach(item => {
        row.appendChild(el("span", `match-tag${shared.has(item.toLowerCase()) ? " shared" : ""}`, item));
    });
    return row;
}

function createMatchCard(match, rank) {
    const name = match.full_name || match.username;
    const card = el("article", "match-card");
    card.dataset.username = match.username;
    card.dataset.lookingFor = match.looking_for || "both";
    card.dataset.source = match.is_placeholder ? "github" : "joined";
    if (match.is_placeholder) card.classList.add("github-only");
    if (rank === 0 && match.score > 0) {
        card.classList.add("top-match");
        card.appendChild(el("span", "top-badge", "Top match"));
    }

    // Header row: avatar | name + meta | score
    card.appendChild(avatar(match, name));

    const main = el("div", "match-main");
    main.appendChild(el("h2", "match-name", name));
    const meta = el("div", "match-meta");
    if (match.is_placeholder) {
        meta.appendChild(withIcon("span", "github-only-badge", "bi-hourglass-split", " Not on GitMatch yet"));
    } else {
        meta.appendChild(el("span", "", `@${match.username}`));
    }
    const school = [match.school, match.major].filter(Boolean).join(" · ");
    if (school) meta.appendChild(withIcon("span", "", "bi-mortarboard", school));
    if (match.location && match.location !== match.school) {
        meta.appendChild(withIcon("span", "", "bi-geo-alt", match.location));
    }
    const login = githubLogin(match.github);
    if (login) {
        const link = withIcon("a", "", "bi-github", login);
        link.href = `https://github.com/${login}`;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        meta.appendChild(link);
    }
    if (!match.is_placeholder) {
        meta.appendChild(el("span", "looking-pill", LOOKING_FOR_LABELS[match.looking_for] || LOOKING_FOR_LABELS.both));
    }
    main.appendChild(meta);
    if (match.bio) main.appendChild(el("p", "match-bio", match.bio));
    card.appendChild(main);

    card.appendChild(scoreRing(match.score || 0));

    // Details: why you match, then their tags.
    const details = el("div", "match-details");
    if (match.reasons && match.reasons.length) {
        const reasons = el("ul", "match-reasons");
        match.reasons.slice(0, 4).forEach(reason => reasons.appendChild(withIcon("li", "", "bi-check2", reason)));
        details.appendChild(reasons);
    }

    const shared = match.shared || { tech: [], interests: [] };
    const techTags = [...(match.skills || []), ...(match.projects || []).flatMap(p => p.technologies || [])];
    const interestTags = [...(match.interests || []), ...(match.cs_interests || []), ...(match.other_interests || [])];
    // One tag per name, ignoring case and -/_ ("Rust" and "rust", "Node-JS" and
    // "node js"); the first spelling wins, so the capitalized language name does.
    const unique = tags => {
        const seen = new Set();
        return tags.filter(tag => {
            const key = String(tag).toLowerCase().replace(/[-_\s]+/g, " ").trim();
            return key && !seen.has(key) && seen.add(key);
        });
    };
    [
        tagRow("Skills", unique(techTags), shared.tech),
        tagRow("Interests", unique(interestTags), shared.interests),
        tagRow("GitHub", match.github_languages, shared.tech),
    ].forEach(row => row && details.appendChild(row));

    const project = match.projects && match.projects[0];
    if (project) {
        const p = el("p", "match-project");
        p.append(icon("bi-folder2-open"), document.createTextNode(" Building "), el("strong", "", project.project_name));
        if (project.description) p.appendChild(document.createTextNode(` — ${project.description}`));
        details.appendChild(p);
    }
    if (details.childElementCount) card.appendChild(details);

    // Actions
    const actions = el("div", "match-actions");
    const pass = withIcon("button", "btn btn-outline-secondary pass-btn", "bi-x-lg", " Pass");
    pass.type = "button";
    const connect = connectButton(match.is_placeholder);
    actions.append(pass, connect);
    card.appendChild(actions);

    addSwipeListeners(card);
    return card;
}

function connectLabel(isPlaceholder) {
    return isPlaceholder ? [icon("bi-send"), document.createTextNode(" Potentially connect")]
        : [icon("bi-person-plus"), document.createTextNode(" Connect")];
}

function connectButton(isPlaceholder) {
    const button = el("button", "btn btn-brand connect-btn");
    button.type = "button";
    if (isPlaceholder) button.title = "They'll get your request when they join GitMatch";
    button.append(...connectLabel(isPlaceholder));
    return button;
}

// ---------- "matched on" strip ----------

function renderMatchedOn(me) {
    if (!me) return;
    matchedOn.replaceChildren();

    const part = (iconName, strong, rest) => {
        const span = el("span");
        span.append(icon(iconName), el("strong", "", strong), document.createTextNode(rest));
        return span;
    };
    matchedOn.appendChild(el("span", "", "Matching on"));
    matchedOn.appendChild(part("bi-tools", String(me.tech_count), ` skill${me.tech_count === 1 ? "" : "s"} & tech`));
    matchedOn.appendChild(part("bi-heart", String(me.interest_count), ` interest${me.interest_count === 1 ? "" : "s"}`));
    if (me.github_connected) {
        matchedOn.appendChild(part("bi-github", "GitHub", me.github_languages.length ? `: ${me.github_languages.join(", ")}` : ""));
    }

    let tip = null;
    if (!me.github_has_username) tip = "Connect your GitHub";
    else if (me.tech_count + me.interest_count < 4) tip = "Add more skills & interests";
    if (tip) {
        const wrap = el("span", "tip");
        const link = el("a", "", `${tip} for better matches →`);
        link.href = "/profile/edit";
        wrap.appendChild(link);
        matchedOn.appendChild(wrap);
    }
    matchedOn.hidden = false;
}

// ---------- filtering + empty state ----------

function cards() {
    return [...matchList.querySelectorAll(".match-card:not(.skeleton)")];
}

function applyFilter() {
    cards().forEach(card => {
        const lf = card.dataset.lookingFor;
        const lookingOk = activeFilter === "all" || lf === activeFilter || lf === "both";
        const sourceOk = activeSource === "all" || card.dataset.source === activeSource;
        card.hidden = !(lookingOk && sourceOk);
    });
    updateEmptyState();
}

function updateEmptyState(title, body) {
    const anyVisible = cards().some(card => !card.hidden);
    emptyState.hidden = anyVisible;
    if (anyVisible) return;
    const filtered = activeFilter !== "all" || activeSource !== "all";
    emptyState.querySelector("h3").textContent = title || (filtered ? "No matches for this filter" : "No more matches");
    emptyState.querySelector("p").textContent = body || "You've seen everyone for now. Check back as more people join.";
}

document.querySelectorAll(".match-filter").forEach(button => {
    button.addEventListener("click", () => {
        document.querySelectorAll(".match-filter").forEach(b => b.classList.toggle("active", b === button));
        activeFilter = button.dataset.filter;
        applyFilter();
    });
});

document.querySelectorAll(".match-source").forEach(button => {
    button.addEventListener("click", () => {
        document.querySelectorAll(".match-source").forEach(b => b.classList.toggle("active", b === button));
        activeSource = button.dataset.source;
        applyFilter();
    });
});

// ---------- loading ----------

async function loadMatches() {
    try {
        const response = await fetch("/api/matches");
        if (!response.ok) throw new Error(`Unable to load matches (${response.status})`);
        const data = await response.json();

        renderMatchedOn(data.me);
        matchList.replaceChildren(...data.matches.map(createMatchCard));
        applyFilter();
    } catch (error) {
        console.error("Matches loading error:", error);
        matchList.replaceChildren();
        updateEmptyState("Couldn't load your matches", "Please refresh the page and try again.");
    }
}

// ---------- connect / pass ----------

function removeCard(card, direction) {
    card.style.setProperty("--leave-x", direction === "right" ? "40px" : "-40px");
    card.classList.add("leaving");
    setTimeout(() => {
        card.remove();
        updateEmptyState();
    }, 250);
}

async function handleConnect(button) {
    const card = button.closest(".match-card");
    if (!card || button.disabled) return;
    const username = card.dataset.username;
    const name = card.querySelector(".match-name").textContent;
    const isPlaceholder = card.dataset.source === "github";

    button.disabled = true;
    button.textContent = "Sending…";

    try {
        const response = await fetch(`/api/connections/${encodeURIComponent(username)}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Unable to send connection request.");

        const accepted = data.status === "accepted";
        document.getElementById("connectionTitle").textContent = accepted ? "It's a match!"
            : isPlaceholder ? "Request saved!" : "Request sent!";
        document.getElementById("connectionMessage").textContent = accepted
            ? `${name} already wanted to connect with you. Say hi in Messages!`
            : isPlaceholder
                ? `${name} isn't on GitMatch yet. They'll get your request when they join, and we'll let you know.`
                : `We'll let ${name} know you want to connect.`;
        if (connectionModal) connectionModal.show();

        removeCard(card, "right");
    } catch (error) {
        console.error("Connection request error:", error);
        alert(error.message);
        button.disabled = false;
        button.replaceChildren(...connectLabel(isPlaceholder));
    }
}

// Saved on the server, so they stay hidden; "People you passed" can undo it.
async function handlePass(button) {
    const card = button.closest(".match-card");
    if (!card || button.disabled) return;
    button.disabled = true;
    try {
        const response = await fetch(`/api/passes/${encodeURIComponent(card.dataset.username)}`, { method: "POST" });
        if (!response.ok) throw new Error((await response.json()).error || "Unable to pass.");
        removeCard(card, "left");
    } catch (error) {
        console.error("Pass error:", error);
        alert(error.message);
        button.disabled = false;
    }
}

// ---------- people you passed ----------

async function showPasses() {
    const list = document.getElementById("passList");
    const empty = document.getElementById("passEmpty");
    list.replaceChildren();
    try {
        const response = await fetch("/api/passes");
        if (!response.ok) throw new Error("Unable to load passes.");
        const { passes } = await response.json();
        empty.hidden = passes.length > 0;
        passes.forEach(person => {
            const item = el("li", "pass-item");
            const label = person.full_name || (person.is_placeholder ? person.github : `@${person.username}`);
            item.appendChild(el("span", "", label));
            if (person.is_placeholder) item.appendChild(el("small", "text-muted ms-2", "not on GitMatch yet"));
            const undo = el("button", "btn btn-link btn-sm ms-auto", "Undo");
            undo.type = "button";
            undo.addEventListener("click", async () => {
                undo.disabled = true;
                const res = await fetch(`/api/passes/${encodeURIComponent(person.username)}`, { method: "DELETE" });
                if (res.ok) {
                    item.remove();
                    empty.hidden = list.childElementCount > 0;
                    loadMatches(); // they're back in your matches
                } else {
                    undo.disabled = false;
                }
            });
            item.appendChild(undo);
            list.appendChild(item);
        });
    } catch (error) {
        console.error("Passes error:", error);
        empty.textContent = "Couldn't load the people you passed.";
        empty.hidden = false;
    }
    if (passesModal) passesModal.show();
}

document.getElementById("showPasses").addEventListener("click", showPasses);

// ---------- add someone by GitHub ----------

const addForm = document.getElementById("addGithubForm");
const addInput = document.getElementById("addGithubInput");
const addButton = document.getElementById("addGithubButton");
const addStatus = document.getElementById("addGithubStatus");

addForm.addEventListener("submit", async event => {
    event.preventDefault();
    const github = addInput.value.trim();
    if (!github) return;
    addButton.disabled = true;
    addStatus.textContent = "Looking them up on GitHub…";
    try {
        const response = await fetch("/api/placeholders", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ github }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Couldn't add them.");
        if (data.existing) {
            addStatus.textContent = `@${github} is already on GitMatch as @${data.existing}.`;
        } else {
            addStatus.textContent = response.status === 201
                ? `Added @${data.user.github}. They're in your matches now.`
                : `@${data.user.github} was already added. They're in your matches.`;
            addInput.value = "";
            await loadMatches();
            const card = cards().find(c => c.dataset.username === data.user.username);
            if (card) {
                matchList.prepend(card);
                card.hidden = false;
                card.scrollIntoView({ behavior: "smooth", block: "center" });
            }
        }
    } catch (error) {
        addStatus.textContent = error.message;
    } finally {
        addButton.disabled = false;
    }
});

// ---------- notifications ----------

async function loadNotifications() {
    try {
        const response = await fetch("/api/notifications");
        if (!response.ok) return;
        const { notifications } = await response.json();
        if (!notifications.length) return;
        const list = document.getElementById("notificationList");
        notifications.forEach(n => {
            const item = el("li");
            if (n.link) {
                const a = el("a", "", n.body);
                a.href = n.link;
                item.appendChild(a);
            } else {
                item.textContent = n.body;
            }
            list.appendChild(item);
        });
        document.getElementById("notifications").hidden = false;
    } catch (error) {
        console.error("Notifications error:", error);
    }
}

document.getElementById("dismissNotifications").addEventListener("click", async () => {
    document.getElementById("notifications").hidden = true;
    await fetch("/api/notifications/read", { method: "POST" });
});

matchList.addEventListener("click", event => {
    const connect = event.target.closest(".connect-btn");
    const pass = event.target.closest(".pass-btn");
    if (connect) handleConnect(connect);
    else if (pass) handlePass(pass);
});

// Swipe right to connect, left to pass (phones).
function addSwipeListeners(card) {
    let startX = 0;
    let startY = 0;
    card.addEventListener("touchstart", event => {
        startX = event.changedTouches[0].screenX;
        startY = event.changedTouches[0].screenY;
    }, { passive: true });
    card.addEventListener("touchend", event => {
        const dx = event.changedTouches[0].screenX - startX;
        const dy = event.changedTouches[0].screenY - startY;
        if (Math.abs(dx) > 100 && Math.abs(dx) > Math.abs(dy)) {
            if (dx > 0) handleConnect(card.querySelector(".connect-btn"));
            else handlePass(card.querySelector(".pass-btn"));
        }
    });
}

loadMatches();
loadNotifications();
