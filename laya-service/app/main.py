"""HTTP API around Laya for git-match.

    GET  /health               no auth; {"ok": true, "model_loaded": bool}
    POST /v1/screen            {"text": str}                      -> allow / review / block
    POST /v1/interest-areas    {"items": [str, ...]}              -> a CS area per interest
    POST /v1/project-areas     {"projects": [{name, description, technologies}, ...]}
                                                                  -> a CS area per project

Every /v1 route needs "Authorization: Bearer <LAYA_API_KEY>".
"""

import hmac
import logging
import os
import threading
import time
from typing import List, Optional

from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

from . import decisions

log = logging.getLogger("laya-service")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

API_KEY = os.environ.get("LAYA_API_KEY", "")
MODEL_ID = os.environ.get("LAYA_MODEL", "convaiinnovations/laya")  # the classic English encoder
MAX_TEXT = 2000

app = FastAPI(title="git-match Laya service", docs_url=None, redoc_url=None)

_agent = None
_agent_lock = threading.Lock()   # one forward pass at a time; torch already uses every core
_load_error: Optional[str] = None


def _load_agent():
    global _agent, _load_error
    try:
        import torch
        import laya

        torch.set_num_threads(max(1, os.cpu_count() or 1))
        started = time.time()
        # vegaml=False: since laya 0.5.0, load() defaults to the much larger vega engine.
        _agent = laya.load(MODEL_ID, vegaml=False, device="cpu")
        log.info("Loaded %s in %.1fs", MODEL_ID, time.time() - started)
    except Exception as exc:  # keep serving /health so the failure is visible
        _load_error = f"{type(exc).__name__}: {exc}"
        log.exception("Could not load the Laya model")


@app.on_event("startup")
def startup():
    if not API_KEY:
        raise RuntimeError("LAYA_API_KEY is not set")
    # Load in the background so /health answers while the model downloads.
    threading.Thread(target=_load_agent, daemon=True).start()


def require_key(authorization: str = Header(default="")):
    token = authorization[7:] if authorization.startswith("Bearer ") else ""
    if not token or not hmac.compare_digest(token, API_KEY):
        raise HTTPException(status_code=401, detail="bad or missing API key")


def _predict(states, questions):
    if _agent is None:
        raise HTTPException(status_code=503, detail=_load_error or "model is still loading")
    with _agent_lock:
        return _agent.predict_batch(states, questions)


@app.get("/health")
def health():
    return {"ok": _agent is not None, "model_loaded": _agent is not None, "error": _load_error}


class ScreenIn(BaseModel):
    text: str = Field(min_length=1, max_length=MAX_TEXT)


@app.post("/v1/screen", dependencies=[Depends(require_key)])
def screen(body: ScreenIn):
    out = _predict([{"message": body.text}], decisions.SCREEN_QUESTIONS)[0]
    return decisions.screen_verdict(out["answers"])


class InterestsIn(BaseModel):
    items: List[str] = Field(min_length=1, max_length=40)


@app.post("/v1/interest-areas", dependencies=[Depends(require_key)])
def interest_areas(body: InterestsIn):
    items = [i.strip()[:200] for i in body.items]
    outs = _predict([{"interest": i} for i in items], decisions.interest_question())
    return {"results": [
        {"item": item, **decisions.area_from_answer(o["answers"]["area"])}
        for item, o in zip(items, outs)
    ]}


class ProjectIn(BaseModel):
    name: str = Field(default="", max_length=200)
    description: str = Field(default="", max_length=MAX_TEXT)
    technologies: List[str] = Field(default_factory=list, max_length=30)


class ProjectsIn(BaseModel):
    projects: List[ProjectIn] = Field(min_length=1, max_length=60)


@app.post("/v1/project-areas", dependencies=[Depends(require_key)])
def project_areas(body: ProjectsIn):
    projects = [p.model_dump() for p in body.projects]
    outs = _predict([decisions.project_state(p) for p in projects], decisions.project_question())
    return {"results": [
        {"name": p["name"], **decisions.area_from_answer(o["answers"]["area"])}
        for p, o in zip(projects, outs)
    ]}
