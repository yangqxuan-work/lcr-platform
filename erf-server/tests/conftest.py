import dataclasses
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from erf_server.config import load_config  # noqa: E402


@pytest.fixture(scope="session")
def cfg(tmp_path_factory):
    base = load_config()
    if not os.path.exists(os.path.join(base.store_dir, "docs.json")):
        pytest.skip("先运行 python scripts/build_store.py 生成 runtime/store")
    return dataclasses.replace(
        base,
        scorer_mode="lexical",
        live=True,
        cache_enabled=False,
        marks_dir="",  # 测试不读真实打标文件；需要打标的用例自己写临时目录
        feedback_dir=str(tmp_path_factory.mktemp("feedback")),
        eval_dir=str(tmp_path_factory.mktemp("eval")),
    )


@pytest.fixture(scope="session")
def client(cfg):
    from fastapi.testclient import TestClient

    from erf_server.service import create_app

    return TestClient(create_app(cfg))


@pytest.fixture(scope="session")
def eval_qid(client):
    return client.get("/api/v1/queries", params={"split": "eval", "limit": 1}).json()["queries"][0]["query_id"]
