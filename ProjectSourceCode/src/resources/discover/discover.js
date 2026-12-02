// Matches page: loads ranked matches from /api/matches (scored in
// src/lib/matching.js) and renders one card per person, best match first.
// All user text is inserted with textContent, never innerHTML.

const matchList = document.getElementById("matchList");
const matchedOn = document.getElementById("matchedOn");
const emptyState = document.getElementById("emptyState");
const modalEl = document.getElementById("connectionModal");
const connectionModal = window.bootstrap ? new bootstrap.Modal(modalEl) : null;

const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const LOOKING_FOR_LABELS = { study: "Study partner", friends: "Friends", both: "Study + friends" };

let activeFilter = "all";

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
    if (rank === 0 && match.score > 0) {
        card.classList.add("top-match");
        card.appendChild(el("span", "top-badge", "Top match"));
    }

    // Header row: avatar | name + meta | score
    card.appendChild(avatar(match, name));

    const main = el("div", "match-main");
    main.appendChild(el("h2", "match-name", name));
    const meta = el("div", "match-meta");
    meta.appendChild(el("span", "", `@${match.username}`));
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
    meta.appendChild(el("span", "looking-pill", LOOKING_FOR_LABELS[match.looking_for] || LOOKING_FOR_LABELS.both));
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
    [
        tagRow("Skills", [...new Set(techTags)], shared.tech),
        tagRow("Interests", [...new Set(interestTags)], shared.interests),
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
    const connect = withIcon("button", "btn btn-brand connect-btn", "bi-person-plus", " Connect");
    connect.type = "button";
    actions.append(pass, connect);
    card.appendChild(actions);

    addSwipeListeners(card);
    return card;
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
    if (!me.github_has_username) tip = "Add your GitHub username";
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
        card.hidden = !(activeFilter === "all" || lf === activeFilter || lf === "both");
    });
    updateEmptyState();
}

function updateEmptyState(title, body) {
    const anyVisible = cards().some(card => !card.hidden);
    emptyState.hidden = anyVisible;
    if (anyVisible) return;
    emptyState.querySelector("h3").textContent = title || (activeFilter === "all" ? "No more matches" : "No matches for this filter");
    emptyState.querySelector("p").textContent = body || "You've seen everyone for now. Check back as more people join.";
}

document.querySelectorAll(".match-filter").forEach(button => {
    button.addEventListener("click", () => {
        document.querySelectorAll(".match-filter").forEach(b => b.classList.toggle("active", b === button));
        activeFilter = button.dataset.filter;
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
        document.getElementById("connectionTitle").textContent = accepted ? "It's a match!" : "Request sent!";
        document.getElementById("connectionMessage").textContent = accepted
            ? `${name} already wanted to connect with you. Say hi in Messages!`
            : `We'll let ${name} know you want to connect.`;
        if (connectionModal) connectionModal.show();

        removeCard(card, "right");
    } catch (error) {
        console.error("Connection request error:", error);
        alert(error.message);
        button.disabled = false;
        button.replaceChildren(icon("bi-person-plus"), document.createTextNode(" Connect"));
    }
}

function handlePass(button) {
    const card = button.closest(".match-card");
    if (card) removeCard(card, "left");
}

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
