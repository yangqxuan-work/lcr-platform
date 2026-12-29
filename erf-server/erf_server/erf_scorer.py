from __future__ import annotations

import hashlib
import os
from typing import Dict, List

import numpy as np

from .config import Config
from .evidence import DocScore, InstanceScore, bag_score, opinion  # noqa: F401
from .scorers import Scorer
from .segment import segment_text

try:  # torch 只有 ERF 打分器才需要
    import torch
    import torch.nn as nn
    import torch.nn.functional as F
except ImportError as exc:  # pragma: no cover
    raise ImportError("ERF 打分器需要 torch 和 transformers：pip install torch transformers") from exc


class CheckpointMismatch(RuntimeError):
    pass


class GatedAttn(nn.Module):
    """ABMIL 门控注意力，Softmax 后 Σ=1。键名与训练的 GatedAttention 一致：V / U / w。"""

    def __init__(self, dim: int, da: int = 128):
        super().__init__()
        self.V = nn.Linear(dim, da, bias=False)
        self.U = nn.Linear(dim, da, bias=False)
        self.w = nn.Linear(da, 1, bias=False)

    def forward(self, h, mask=None):
        lg = self.w(torch.tanh(self.V(h)) * torch.sigmoid(self.U(h))).squeeze(-1)
        if mask is not None:
            lg = lg.masked_fill(~mask, float("-inf"))
        return F.softmax(lg, dim=-1).unsqueeze(-1)


class ERFModel(nn.Module):
    """镜像 ERFCode/core/bert_model1.FirstModel（dual 方向、dual 流）：
    state-dict 键 bert.* / T_trunk.* / T_head.* / R_trunk.* / R_head.* / attention.*。"""

    def __init__(self, path: str, tau: float = 0.1):
        super().__init__()
        from transformers import AutoConfig, AutoModel

        cfg = AutoConfig.from_pretrained(path)
        # 目录里只有 config 和词表时按结构新建：ERF 权重里已经含全部 bert.* 键，随后会被严格加载覆盖。
        has_weights = any(os.path.isfile(os.path.join(path, n)) for n in ("pytorch_model.bin", "model.safetensors"))
        build = (lambda **kw: AutoModel.from_pretrained(path, config=cfg, **kw)) if has_weights else (lambda **kw: AutoModel.from_config(cfg, **kw))
        try:
            self.bert = build(attn_implementation="eager")
        except TypeError:  # 老版本 transformers
            self.bert = build()
        h = cfg.hidden_size
        self.tau = float(tau)
        self.T_trunk = nn.Sequential(nn.Linear(h, 128), nn.ReLU())
        self.T_head = nn.Linear(128, 2)
        self.R_trunk = nn.Sequential(nn.Linear(h, 128), nn.ReLU())
        self.R_head = nn.Sequential(nn.Linear(128, 2), nn.Tanh())
        self.attention = GatedAttn(h)

    def _ev(self, logit):
        return torch.exp(torch.tanh(logit) / self.tau)

    @torch.no_grad()
    def forward_bags(self, ids3, mask3, types3, lam: float = 1.0, want_attn: bool = False) -> Dict:
        B, K, L = ids3.shape
        out = self.bert(input_ids=ids3.view(B * K, L), attention_mask=mask3.view(B * K, L),
                        token_type_ids=types3.view(B * K, L), output_attentions=want_attn)
        h = out.pooler_output.view(B, K, -1)
        vm = mask3.sum(-1) > 0                                       # [B,K]
        h = torch.where(vm.unsqueeze(-1), h, torch.zeros_like(h))    # 补齐行不参与任何计算
        a_k = self.attention(h, vm)                                  # [B,K,1]，Σ=1
        h_bag = (a_k * h).sum(1)
        bag_logits = self.T_head(self.T_trunk(h_bag))                # [B,2]
        E_pos, E_neg = self._ev(bag_logits[:, 0]), self._ev(bag_logits[:, 1])
        score = (E_pos + lam) / (E_pos + E_neg + 2 * lam)
        td = self.T_head(self.T_trunk(h)).detach()                   # 实例路径 detach，与训练一致
        r = self.R_head(self.R_trunk(h))
        zero = torch.zeros_like(td[..., 0])
        res = {
            "E_pos": E_pos.cpu().numpy(), "E_neg": E_neg.cpu().numpy(), "score": score.cpu().numpy(),
            "e_pos_k": torch.where(vm, self._ev(td[..., 0] + r[..., 0]), zero).cpu().numpy(),
            "e_neg_k": torch.where(vm, self._ev(td[..., 1] + r[..., 1]), zero).cpu().numpy(),
            "a_k": a_k.squeeze(-1).cpu().numpy(),
        }
        if want_attn:
            cls_row = out.attentions[-1].mean(dim=1)[:, 0, :].view(B, K, L) * mask3.float()
            mn = cls_row.min(dim=-1, keepdim=True).values
            mx = cls_row.max(dim=-1, keepdim=True).values
            res["tok_attn"] = ((cls_row - mn) / (mx - mn + 1e-9)).cpu().numpy()
        return res


def load_weights_strict(model: nn.Module, path: str) -> None:
    sd = torch.load(path, map_location="cpu")
    for key in ("state_dict", "model", "model_state_dict"):
        if isinstance(sd, dict) and key in sd and isinstance(sd[key], dict):
            sd = sd[key]
            break
    if any(k.startswith("module.") for k in sd):
        sd = {k[7:]: v for k, v in sd.items()}
    res = model.load_state_dict(sd, strict=False)
    if res.missing_keys or res.unexpected_keys:
        raise CheckpointMismatch(
            f"ERF 权重与模型结构不一致：缺 {len(res.missing_keys)} 个键 {res.missing_keys[:8]}，"
            f"多 {len(res.unexpected_keys)} 个键 {res.unexpected_keys[:8]}。"
            "拒绝启动：否则前台会展示随机初始化的证据头。"
        )


def file_sha1(path: str) -> str:
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 22), b""):
            h.update(chunk)
    return h.hexdigest()


class ErfScorer(Scorer):
    name = "erf"
    evidence_scale = "raw_exp_tanh"
    capabilities = {"conflict_channel": True, "opinion": True, "token_attention": True, "highlights": False}

    def __init__(self, cfg: Config):
        if not (cfg.erf_weights and os.path.isfile(cfg.erf_weights)):
            raise FileNotFoundError(f"scorer.erf_weights 不存在：{cfg.erf_weights!r}")
        if not (cfg.model_path and os.path.isdir(cfg.model_path)):
            raise FileNotFoundError(f"scorer.model_path（Criminal-BERT 目录）不存在：{cfg.model_path!r}")
        from transformers import BertTokenizer

        self.cfg, self.K = cfg, cfg.K
        self.batch_docs = max(1, 64 // self.K)  # 每次前向约 64 条序列，与 K=16、4 篇一批的显存相当
        self.tok = BertTokenizer.from_pretrained(cfg.model_path)
        dev = cfg.device
        if dev == "auto":
            dev = "cuda" if torch.cuda.is_available() else "cpu"
        self.device = torch.device(dev)
        self.model = ERFModel(cfg.model_path, tau=cfg.tau)
        load_weights_strict(self.model, cfg.erf_weights)
        self.model.eval().to(self.device)
        self.ckpt_hash = file_sha1(cfg.erf_weights)
        self.weights_loaded = True
        self.label = "ERF 句子级证据模型"

    def prepare_query(self, text: str) -> str:
        return text[: self.cfg.query_max_char]

    def _encode(self, q: str, model_texts: List[str]):
        real_k = len(model_texts)
        sents = model_texts + [" "] * (self.K - real_k)
        enc = self.tok([q] * self.K, sents, max_length=self.cfg.max_len, truncation=True,
                       padding="max_length", return_tensors="pt")
        if real_k < self.K:
            enc["attention_mask"][real_k:, :] = 0
        return enc

    @staticmethod
    def _trim(ids, mask, typ):
        """把批内多余的 padding 列切掉：注意力掩码已经让 padding 不参与计算，结果不变，只省算力。"""
        width = max(1, int(mask.sum(-1).max()))
        return ids[..., :width], mask[..., :width], typ[..., :width]

    def score_docs(self, qctx, items: List[tuple], lam: float, with_tokens: bool = False,
                   full: bool = False) -> List[DocScore]:
        out: List[DocScore] = []
        for lo in range(0, len(items), self.batch_docs):
            chunk = items[lo: lo + self.batch_docs]
            segs = [segment_text(t, self.cfg.split_mode, self.cfg.max_len_per_inst, self.K) or
                    [{"pos": 0, "text": " ", "model_text": " ", "start": 0, "end": 0}] for _, t in chunk]
            encs = [self._encode(qctx, [s["model_text"] for s in sg]) for sg in segs]
            ids, mask, typ = self._trim(*(torch.stack([e[k] for e in encs]).to(self.device)
                                          for k in ("input_ids", "attention_mask", "token_type_ids")))
            res = self.model.forward_bags(ids, mask, typ, lam=lam, want_attn=with_tokens)
            for b, ((doc_id, text), sg) in enumerate(zip(chunk, segs)):
                insts = []
                for j, s in enumerate(sg):
                    inst = InstanceScore(index=j, pos=s["pos"], text=s["text"], start=s["start"], end=s["end"],
                                         e_pos=float(res["e_pos_k"][b, j]), e_neg=float(res["e_neg_k"][b, j]),
                                         a_k=float(res["a_k"][b, j]))
                    if with_tokens:
                        inst.top_tokens = self._tokens(encs[b], j, res["tok_attn"][b, j], inst.e_pos)
                    insts.append(inst)
                allsegs = segment_text(text, self.cfg.split_mode, self.cfg.max_len_per_inst)
                ds = DocScore(doc_id=doc_id, score=float(res["score"][b]), E_pos=float(res["E_pos"][b]),
                              E_neg=float(res["E_neg"][b]), instances=insts, total_chars=len(text),
                              n_instances_total=len(allsegs), selection="prefix")
                if full:
                    ds.instances += self._tail(qctx, allsegs[self.K:], lam, with_tokens)
                    ds.selection = "full"
                out.append(ds)
        return out

    def warmup(self) -> None:
        """加载后跑一次极小的前向（触发设备初始化和算子编译），首个真实请求不再多等。"""
        self.score_docs(self.prepare_query("被告人实施违法行为。"), [("__warmup__", "被告人实施违法行为，依法应予处罚。")], 1.0)

    def _tail(self, qctx, segs: List[Dict], lam: float, with_tokens: bool) -> List[InstanceScore]:
        """第一窗之后的句子：每 K 句一窗各自过模型，只取逐句证据；整篇得分仍以第一窗为准。"""
        out: List[InstanceScore] = []
        step = self.K * self.batch_docs
        for lo in range(0, len(segs), step):
            wins = [segs[i: i + self.K] for i in range(lo, min(lo + step, len(segs)), self.K)]
            encs = [self._encode(qctx, [s["model_text"] for s in w]) for w in wins]
            ids, mask, typ = self._trim(*(torch.stack([e[k] for e in encs]).to(self.device)
                                          for k in ("input_ids", "attention_mask", "token_type_ids")))
            res = self.model.forward_bags(ids, mask, typ, lam=lam, want_attn=with_tokens)
            for b, w in enumerate(wins):
                for j, s in enumerate(w):
                    inst = InstanceScore(index=s["pos"], pos=s["pos"], text=s["text"], start=s["start"], end=s["end"],
                                         e_pos=float(res["e_pos_k"][b, j]), e_neg=float(res["e_neg_k"][b, j]),
                                         a_k=float(res["a_k"][b, j]))
                    if with_tokens:
                        inst.top_tokens = self._tokens(encs[b], j, res["tok_attn"][b, j], inst.e_pos)
                    out.append(inst)
        return out

    def score_doc(self, qctx, doc_id: str, text: str, lam: float, with_tokens: bool = False,
                  full: bool = False) -> DocScore:
        return self.score_docs(qctx, [(doc_id, text)], lam, with_tokens, full)[0]

    def _tokens(self, enc, j: int, attn_row, e_pos: float) -> List[Dict]:
        weight = e_pos / (e_pos + 1.0)
        toks = []
        for tid, typ, sc in zip(enc["input_ids"][j].tolist(), enc["token_type_ids"][j].tolist(), attn_row.tolist()):
            if typ != 1:
                continue
            w = self.tok.convert_ids_to_tokens([tid])[0]
            if w in ("[SEP]", "[PAD]", "[UNK]", "[CLS]"):
                continue
            toks.append((w.replace("##", ""), float(sc) * weight))
        top = sorted(toks, key=lambda x: -x[1])[:20]
        mx = top[0][1] if top and top[0][1] > 0 else 1.0
        return [{"token": t, "score": s / mx} for t, s in top]

    def health(self) -> Dict:
        return {"device": str(self.device), "ckpt_hash": self.ckpt_hash}
