#!/usr/bin/env bash
# P-08 年龄判定（从 update.yml 抽出，工作流与回归测试共用同一份逻辑）：
# 输入环境变量 FILE_TS（best-ips.txt 最后变更的 epoch 秒，可为空/非法）、NOW_EPOCH（可选，默认当前秒）、
# MAX_AGE_SECONDS（可选，默认 1209600=14 天）。stdout 只输出 SKIP_SYNC=1 或 SKIP_SYNC=0；
# 未来时间戳、超限、缺失/非法时间一律 SKIP_SYNC=1（fail-closed）。警告走 stderr，不污染判定输出。
MAX_AGE_SECONDS="${MAX_AGE_SECONDS:-1209600}"
NOW_EPOCH="${NOW_EPOCH:-$(date +%s)}"
FILE_TS="${FILE_TS:-}"
if ! printf '%s' "$FILE_TS" | grep -Eq '^-?[0-9]+$'; then
  echo "::warning::cf-termux-pick best-ips.txt 无法确定最后更新时间（git log 无输出或时间戳非法），按无法确认新鲜度处理，跳过同步，沿用现有 manual.txt，请人工确认" >&2
  echo "SKIP_SYNC=1"
  exit 0
fi
AGE_SECONDS=$(( NOW_EPOCH - FILE_TS ))
if [[ "$AGE_SECONDS" -lt 0 ]]; then
  echo "::warning::cf-termux-pick best-ips.txt 最后更新时间在未来（时间戳异常），按无法确认新鲜度处理，跳过同步，沿用现有 manual.txt，请人工确认" >&2
  echo "SKIP_SYNC=1"
  exit 0
fi
if [[ "$AGE_SECONDS" -gt "$MAX_AGE_SECONDS" ]]; then
  AGE_DAYS=$(( AGE_SECONDS / 86400 ))
  echo "::warning::cf-termux-pick best-ips.txt 已 ${AGE_DAYS} 天没有更新（阈值 14 天），跳过同步，沿用现有 manual.txt，请确认该仓库是否已停更" >&2
  echo "SKIP_SYNC=1"
  exit 0
fi
echo "SKIP_SYNC=0"
