#!/usr/bin/env bash
# self-heal.sh — 每分钟自检（供 cron 调用），只做检查和恢复，不发任何消息。
#   * unit 文件缺失 -> 从仓库重装 unit（daemon-reload + enable + start）
#   * 服务没在跑 -> 启动它
#   * 凭据文件缺失 -> 什么都不做（没凭据的服务起不来，避免空转重启循环）
# 用法：./tools/self-heal.sh [仓库根目录，默认脚本所在仓库的根目录]
# cron 示例：* * * * * /home/qqfront/qq-muse-bridge-front/tools/self-heal.sh >> /home/qqfront/qq-muse-bridge-front/logs/self-heal.log 2>&1
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
UNIT_SRC="$ROOT/front/qq-front.service"
UNIT_DST="/etc/systemd/system/qq-front.service"
CREDS="$ROOT/credentials.env"
LOG="$ROOT/logs/self-heal.log"
mkdir -p "$ROOT/logs"

stamp() { date '+%Y-%m-%d %H:%M:%S %z'; }

if [ ! -f "$CREDS" ]; then
  echo "[$(stamp)] credentials.env 缺失，自检跳过" >> "$LOG"
  exit 0
fi

# 1) unit 文件缺失 -> 重装
if [ ! -f "$UNIT_DST" ]; then
  echo "[$(stamp)] unit 文件缺失，重装 $UNIT_SRC -> $UNIT_DST" >> "$LOG"
  cp "$UNIT_SRC" "$UNIT_DST"
  systemctl daemon-reload
  systemctl enable qq-front >/dev/null 2>&1 || true
fi

# 2) 服务没在跑 -> 启动
if ! systemctl is-active --quiet qq-front; then
  echo "[$(stamp)] qq-front 未运行，正在启动" >> "$LOG"
  if systemctl start qq-front; then
    echo "[$(stamp)] qq-front 启动成功" >> "$LOG"
  else
    echo "[$(stamp)] qq-front 启动失败（见 journalctl -u qq-front）" >> "$LOG"
    exit 1
  fi
fi

exit 0
