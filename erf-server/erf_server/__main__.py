import argparse

import uvicorn

from .config import load_config
from .service import create_app


def main() -> None:
    ap = argparse.ArgumentParser(description="ERF 法律案例检索服务")
    ap.add_argument("--config", default=None)
    ap.add_argument("--host", default=None)
    ap.add_argument("--port", type=int, default=None)
    args = ap.parse_args()
    cfg = load_config(args.config)
    uvicorn.run(create_app(cfg), host=args.host or cfg.host, port=args.port or cfg.port, log_level="info")


if __name__ == "__main__":
    main()
