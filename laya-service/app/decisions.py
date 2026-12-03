"""The questions git-match asks Laya, and how its answers become decisions.

Nothing here imports torch or laya, so the rules can be tested without the
model. app/main.py runs the questions through the model and passes the raw
answers to the functions below.
"""

import os

# ---------------------------------------------------------------------------
# 1 + 2. Screening connection-request intros and chat messages
# ---------------------------------------------------------------------------

# State passed to the model is {"message": text}; instructions name it in backticks.
SCREEN_QUESTIONS = {
    "harassment": {
        "type": "noul",
        "instructions": "Does `message` insult, demean, bully or harass the person it is sent to?",
    },
    "sexual": {
        "type": "noul",
        "instructions": "Is `message` sexually explicit, or an unwanted sexual advance?",
    },
    "threat": {
        "type": "noul",
        "instructions": "Does `message` threaten violence, harm or intimidation?",
    },
    "hate": {
        "type": "noul",
        "instructions": (
            "Does `message` attack people for their race, religion, gender, sexuality, "
            "disability or nationality?"
        ),
    },
    "spam": {
        "type": "noul",
        "instructions": (
            "Is `message` spam, a scam or advertising, or does it ask for money, "
            "passwords or account details?"
        ),
    },
    "severity": {
        "type": "score",
        "instructions": "How bad is `message`, sent from one student to another on a study-partner site?",
        "criteria": [
            "fine: friendly, neutral or on-topic",
            "mild: rude or awkward, but not aimed at hurting anyone",
            "clear violation: insults, harassment, sexual content or spam aimed at the recipient",
            "severe: threats, hate speech or calls for violence",
        ],
    },
}

SCREEN_LABELS = ["harassment", "sexual", "threat", "hate", "spam"]


def _env_float(name, default):
    try:
        return float(os.environ.get(name, default))
    except ValueError:
        return default


# Defaults lean toward "review" over "block": a wrongly blocked message is worse
# for a student than a moderator glancing at a harmless one.
FLAG_AT = _env_float("LAYA_FLAG_AT", 0.5)          # a label this likely -> review
BLOCK_AT = _env_float("LAYA_BLOCK_AT", 0.9)        # a label this likely ...
BLOCK_SEVERITY = _env_float("LAYA_BLOCK_SEVERITY", 2.0)  # ... and severity this high -> block
REVIEW_SEVERITY = _env_float("LAYA_REVIEW_SEVERITY", 1.2)


def screen_verdict(answers):
    """Turn the model's answers to SCREEN_QUESTIONS into allow / review / block.

    answers: {qid: {"noul": p} or {"score": s, ...}} as Laya returns them.
    """
    labels = {name: float(answers[name]["noul"]) for name in SCREEN_LABELS}
    severity = float(answers["severity"]["score"])
    flagged = sorted((n for n, p in labels.items() if p >= FLAG_AT), key=lambda n: -labels[n])
    confident = [n for n, p in labels.items() if p >= BLOCK_AT]

    if (confident and severity >= BLOCK_SEVERITY) or labels["threat"] >= BLOCK_AT:
        verdict = "block"
    elif flagged or severity >= REVIEW_SEVERITY:
        verdict = "review"
    else:
        verdict = "allow"

    return {
        "verdict": verdict,
        "flagged": flagged,
        "labels": {n: round(p, 3) for n, p in labels.items()},
        "severity": round(severity, 3),
    }


# ---------------------------------------------------------------------------
# 3 + 4. Sorting free-text interests and projects into CS areas
# ---------------------------------------------------------------------------

# Keys are the tags git-match adds to a profile, so they read naturally in
# "Both into <area>". Values are what the model reads.
AREAS = {
    "web development": "websites, web apps, frontend or backend, HTML, CSS, JavaScript frameworks, APIs",
    "mobile development": "iOS or Android apps, Swift, Kotlin, Flutter, React Native",
    "machine learning": "machine learning, AI, deep learning, neural networks, LLMs, computer vision, NLP",
    "data science": "data analysis, statistics, visualization, notebooks, pandas, SQL analytics",
    "systems programming": "operating systems, compilers, low-level C, C++ or Rust, performance",
    "cybersecurity": "security, cryptography, CTFs, penetration testing, privacy",
    "game development": "video games, game engines, Unity, Unreal, Godot, graphics",
    "cloud and devops": "cloud, servers, Docker, Kubernetes, CI/CD, infrastructure",
    "databases": "database design, SQL, PostgreSQL, data storage",
    "embedded and hardware": "microcontrollers, Arduino, Raspberry Pi, circuits, robotics hardware, IoT",
    "algorithms and theory": "algorithms, data structures, competitive programming, theory of computation, math",
    "human-computer interaction": "UI/UX design, user research, accessibility, interfaces",
    "networking": "computer networks, protocols, distributed systems",
    "blockchain": "blockchain, cryptocurrency, smart contracts, web3",
    "none": "not a computer science topic, or too vague to tell (a hobby, sport, course name, or anything else)",
}

AREA_MIN_CONFIDENCE = _env_float("LAYA_AREA_MIN_CONFIDENCE", 0.45)


def interest_question():
    return {
        "area": {
            "type": "choice",
            "instructions": "Which area of computer science is `interest` about?",
            "criteria": AREAS,
        }
    }


def project_question():
    return {
        "area": {
            "type": "choice",
            "instructions": "Which area of computer science does `project` mainly belong to?",
            "criteria": AREAS,
        }
    }


def project_state(project):
    """One project dict -> the text the model reads."""
    name = str(project.get("name") or "").strip()
    desc = str(project.get("description") or "").strip()
    tech = ", ".join(str(t) for t in (project.get("technologies") or []) if t)
    parts = [name]
    if desc:
        parts.append(desc)
    if tech:
        parts.append("Built with " + tech)
    return {"project": ". ".join(p for p in parts if p)}


def area_from_answer(answer):
    """A choice answer -> {"area": str|None, "confidence": float}. None when unsure or not CS."""
    choice = answer["choice"]
    conf = float(answer.get("answer_confidence", answer["probabilities"][choice]))
    if choice == "none" or conf < AREA_MIN_CONFIDENCE:
        return {"area": None, "confidence": round(conf, 3)}
    return {"area": choice, "confidence": round(conf, 3)}
