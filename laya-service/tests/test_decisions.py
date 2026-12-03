"""Rules only, no model: python -m pytest tests (or python tests/test_decisions.py)."""
import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from app import decisions as d


def answers(severity=0.0, **labels):
    out = {n: {"noul": labels.get(n, 0.01)} for n in d.SCREEN_LABELS}
    out["severity"] = {"score": severity}
    return out


def test_friendly_message_is_allowed():
    assert d.screen_verdict(answers())["verdict"] == "allow"


def test_likely_label_goes_to_review():
    r = d.screen_verdict(answers(severity=0.8, spam=0.7))
    assert r["verdict"] == "review" and r["flagged"] == ["spam"]


def test_confident_and_severe_is_blocked():
    assert d.screen_verdict(answers(severity=2.4, harassment=0.95))["verdict"] == "block"


def test_confident_but_mild_is_only_reviewed():
    assert d.screen_verdict(answers(severity=0.9, harassment=0.95))["verdict"] == "review"


def test_confident_threat_is_always_blocked():
    assert d.screen_verdict(answers(severity=0.5, threat=0.93))["verdict"] == "block"


def choice(label, conf):
    return {"choice": label, "probabilities": {label: conf}, "answer_confidence": conf}


def test_area_none_and_low_confidence_are_dropped():
    assert d.area_from_answer(choice("none", 0.9))["area"] is None
    assert d.area_from_answer(choice("databases", 0.2))["area"] is None
    assert d.area_from_answer(choice("databases", 0.8))["area"] == "databases"


def test_every_area_key_is_a_clean_tag():
    for key in d.AREAS:
        assert key == key.strip().lower()


def test_project_state_joins_fields():
    s = d.project_state({"name": "Chess AI", "description": "Plays chess", "technologies": ["Python"]})
    assert s == {"project": "Chess AI. Plays chess. Built with Python"}


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
    print("ok")
