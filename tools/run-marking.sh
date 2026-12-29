#!/usr/bin/env bash
# 关键句打标一键脚本：统计 → 试跑一个案情 → 确认后全量 → 覆盖检查。
#
# 用法（在 lcr-platform 目录下）：
#   tools/run-marking.sh                 # 交互：试跑 330 号案情，看完结果再决定是否全量
#   tools/run-marking.sh --yes           # 不询问，试跑后直接全量
#   tools/run-marking.sh --batch         # 全量走 Batch 接口（半价；中转网关一般不支持，失败就去掉这个参数）
#   tools/run-marking.sh --trial 5156    # 换一个试跑案情
#   tools/run-marking.sh --report        # 只看覆盖情况
#
# 环境变量：
#   ANTHROPIC_API_KEY     必填（或已 ant auth login）
#   ANTHROPIC_BASE_URL    走中转网关时填
#   LCR_MARK_MODEL        默认 claude-haiku-5-5
#   LCR_MARK_CONCURRENCY  实时模式并发数，默认 4
#
# 中途断了直接重跑：已标好且原文没变的候选会跳过。
set -euo pipefail
cd "$(dirname "$0")/.."

TRIAL=330
YES=0
BATCH=""
ONLY_REPORT=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --yes|-y) YES=1 ;;
    --batch) BATCH="--batch" ;;
    --trial) TRIAL="$2"; shift ;;
    --report) ONLY_REPORT=1 ;;
    -h|--help) sed -n 2,20p "$0"; exit 0 ;;
    *) echo "不认识的参数：$1" >&2; exit 64 ;;
  esac
  shift
done

SCRIPT=tools/mark-key-sentences.ts
[[ -f erf-server/runtime/store/docs.json ]] || { echo "缺少 erf-server/runtime/store，先运行 erf-server/scripts/build_store.py" >&2; exit 1; }
command -v node >/dev/null || { echo "需要 Node 24" >&2; exit 1; }

if [[ $ONLY_REPORT -eq 1 ]]; then
  node "$SCRIPT" --all --report
  exit $?
fi

echo "== 1/4 统计 =="
node "$SCRIPT" --all --dry-run
echo "模型：${LCR_MARK_MODEL:-claude-haiku-5-5}  网关：${ANTHROPIC_BASE_URL:-官方接口}"

echo
echo "== 2/4 试跑案情 $TRIAL =="
node "$SCRIPT" --queries "$TRIAL"
node "$SCRIPT" --queries "$TRIAL" --report || true
echo "试跑结果：erf-server/marks/$TRIAL.json"

if [[ $YES -ne 1 ]]; then
  read -r -p "看过试跑结果了吗？继续全量打标？[y/N] " answer
  [[ "$answer" == "y" || "$answer" == "Y" ]] || { echo "已停止。"; exit 0; }
fi

echo
echo "== 3/4 全量打标 =="
node "$SCRIPT" --all $BATCH || echo "有失败的候选，下面的检查会列出来；重跑本脚本只补缺的。"

echo
echo "== 4/4 覆盖检查 =="
node "$SCRIPT" --all --report
