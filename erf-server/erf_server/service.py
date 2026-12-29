import glob
import json
import os
import re
import threading
import time
import uuid
from typing import Dict, Optional

from fastapi import FastAPI, Query, Request
from fastapi.responses import HTMLResponse, JSONResponse
from pydantic import BaseModel, Field

try:
    from typing import Literal
except ImportError:  # pragma: no cover
    from typing_extensions import Literal

from . import annotations
from .config import Config, load_config
from .report import build_report
from .retrieval import Retriever
from .scorers import Scorer
from .store import StoreError

API = "/api/v1"
REF_RE = re.compile(r"^[\w:\-]{1,64}$")
STORE_FILES = ("queries.json", "candidates.json", "labels.json", "docs.json", "meta.json")


class SearchReq(BaseModel):
    mode: Literal["benchmark", "free"] = "benchmark"
    query_id: Optional[str] = Field(None, max_length=16)
    query_text: Optional[str] = Field(None, max_length=20000)
    pool_k: int = Field(100, ge=1, le=100)
    top_k: int = Field(10, ge=1, le=50)
    lambda_alpha: float = Field(1.0, gt=0, le=10)


class EvidenceReq(BaseModel):
    doc_id: str = Field(..., max_length=16)
    query_id: Optional[str] = Field(None, max_length=16)
    query_text: Optional[str] = Field(None, max_length=20000)
    lambda_alpha: float = Field(1.0, gt=0, le=10)


class RetrieveReq(BaseModel):
    query_text: Optional[str] = Field(None, max_length=20000)
    query_id: Optional[str] = Field(None, max_length=16)


class FeedbackReq(BaseModel):
    kind: Literal["useful", "useless", "label_suspect"]
    query_ref: str = Field(..., max_length=64)
    doc_id: Optional[str] = Field(None, max_length=16)
    note: Optional[str] = Field(None, max_length=500)


def read_metrics(eval_dir: str) -> Dict:
    """只转发 runtime/eval/*.json 里已有的内容，没有文件就明说没有。"""
    items = []
    for path in sorted(glob.glob(os.path.join(eval_dir, "*.json")))[:20]:
        name = os.path.basename(path)
        try:
            if os.path.getsize(path) > 2_000_000:
                items.append({"name": name, "error": "文件超过 2MB，未读取"})
                continue
            with open(path, encoding="utf-8") as f:
                items.append({"name": name, "data": json.load(f)})
        except (OSError, ValueError):
            items.append({"name": name, "error": "无法解析为 JSON"})
    return {"available": any("data" in i for i in items), "files": items}


def create_app(cfg: Optional[Config] = None, scorer: Optional[Scorer] = None) -> FastAPI:
    cfg = cfg or load_config()
    rt = Retriever(cfg, scorer=scorer)
    lock, fb_lock = threading.Lock(), threading.Lock()
    app = FastAPI(title="ERF 法律案例检索服务", version="0.1.0")
    app.state.rt = rt

    def wrap(payload: Dict) -> Dict:
        payload["engine"] = rt.scorer.engine()
        return payload

    @app.exception_handler(StoreError)
    async def store_error(_: Request, exc: StoreError):
        return JSONResponse(status_code=exc.status, content=wrap({"error": {"code": exc.code, "message": exc.message}}))

    @app.get("/health")
    def health():
        h = rt.scorer.health()
        ok = all(os.path.exists(os.path.join(cfg.store_dir, n)) for n in STORE_FILES)
        return wrap({"status": "ok" if ok else "degraded", "device": h.get("device", "cpu"),
                     "models_loaded": rt.scorer.weights_loaded, "ckpt_hash": h.get("ckpt_hash"), "K": cfg.K,
                     "split_mode": cfg.split_mode, "bm25_ready": rt.bm25.n_docs == len(rt.store.doc_ids),
                     "data_paths_ok": ok, "n_docs": len(rt.store.doc_ids),
                     "live": cfg.live, "cache": rt.cache_info(), "marks": rt.marks.info()})

    @app.get(API + "/queries")
    def list_queries(split: str = Query("all"), limit: int = Query(10, ge=1, le=200)):
        if split == "train" and not rt.allow_train:
            raise StoreError(404, "query_not_found", "没有可列出的训练查询")
        qs = rt.store.list_queries(split, limit)
        return wrap({"split": split, "count": len(qs), "queries": qs})

    @app.get(API + "/queries/{query_id}")
    def get_query(query_id: str):
        _, text = rt.resolve(query_id, None)
        q = dict(rt.store.query(query_id))
        grades = list(rt.store.labels.get(q["query_id"], {}).values())
        q["label_counts"] = {str(g): grades.count(g) for g in (3, 2, 1, 0)}
        return wrap(q)

    @app.get(API + "/case/{doc_id}")
    def get_case(doc_id: str):
        return wrap(rt.case(doc_id))

    @app.get(API + "/case/{doc_id}/annotations")
    def get_annotations(doc_id: str):
        doc = rt.store.doc(doc_id)
        status, data = annotations.read(cfg.annotations_dir, str(doc_id), doc)
        if data is None:
            message = {"absent": "这篇文书没有离线标注", "stale": "离线标注对应的原文已变化，需要重新标注",
                       "invalid": "离线标注文件校验未通过"}[status]
            return JSONResponse(status_code=404, content=wrap(
                {"error": {"code": "annotations_not_found", "message": message}, "stale": status == "stale"}))
        return wrap({"doc_id": str(doc_id), "version": data["version"], "generator": data["generator"],
                     "reviewed": data["reviewed"], "source_sha1": data["source_sha1"], "profile": data["profile"],
                     "items": data["items"], "missing": data["missing"]})

    @app.post(API + "/search")
    def search(req: SearchReq):
        with lock:
            return wrap(rt.search(req.mode, req.query_id, req.query_text, req.pool_k, req.top_k, req.lambda_alpha))

    @app.post(API + "/retrieve")
    def retrieve(req: RetrieveReq):
        with lock:
            return wrap(rt.retrieve(req.query_text, req.query_id))

    @app.post(API + "/evidence")
    def evidence(req: EvidenceReq):
        with lock:
            return wrap(rt.evidence(req.doc_id, req.query_id, req.query_text, req.lambda_alpha))

    @app.post(API + "/feedback")
    def feedback(req: FeedbackReq):
        if not REF_RE.match(req.query_ref):
            raise StoreError(422, "bad_query_ref", "query_ref 只能含字母、数字、下划线、冒号和连字符")
        if req.doc_id is not None:
            rt.store.doc(req.doc_id)
        eng = rt.scorer.engine()
        rec = {"id": uuid.uuid4().hex[:12], "ts": time.strftime("%Y-%m-%dT%H:%M:%S"), "kind": req.kind,
               "query_ref": req.query_ref, "doc_id": req.doc_id, "note": req.note,
               "scorer": eng["scorer"], "weights_loaded": eng["weights_loaded"]}
        os.makedirs(cfg.feedback_dir, exist_ok=True)
        path = os.path.join(cfg.feedback_dir, time.strftime("feedback-%Y%m%d.jsonl"))
        with fb_lock, open(path, "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        return wrap({"ok": True, "id": rec["id"]})

    @app.get(API + "/metrics")
    def metrics():
        return wrap(read_metrics(cfg.eval_dir))

    @app.get(API + "/report", response_class=HTMLResponse)
    def report(query_id: Optional[str] = Query(None, max_length=16), q: Optional[str] = Query(None, max_length=2000),
               top_k: int = Query(5, ge=1, le=20), lambda_alpha: float = Query(1.0, gt=0, le=10)):
        mode = "benchmark" if query_id else "free"
        with lock:
            res = rt.search(mode, query_id, q, 100, top_k, lambda_alpha)
            evs = {r["doc_id"]: rt.evidence(r["doc_id"], res["query_id"], res["query_text"] if mode == "free" else None,
                                            lambda_alpha) for r in res["results"]}
        return HTMLResponse(build_report(res, evs, rt.scorer.engine()))

    return app
