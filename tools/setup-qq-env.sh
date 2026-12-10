#!/usr/bin/env bash
# setup-qq-env.sh — 交互式写入凭据文件（AppID / AppSecret）。
# 用法：./tools/setup-qq-env.sh [凭据文件路径，默认 ./credentials.env]
# Secret 全程不回显、不进 shell 历史、不写进日志；文件权限强制 0600。
set -euo pipefail

CREDS="${1:-./credentials.env}"

if [ -e "$CREDS" ]; then
  printf '凭据文件已存在：%s\n' "$CREDS"
  printf '覆盖它吗？[y/N] '
  read -r ans
  case "$ans" in
    y|Y) ;;
    *) echo '已取消，未改动。'; exit 0 ;;
  esac
fi

printf 'QQ 开放平台 AppID：'
read -r app_id
if [ -z "$app_id" ]; then echo 'AppID 不能为空。' >&2; exit 1; fi

printf 'QQ 开放平台 AppSecret（输入不回显）：'
read -rs app_secret
echo
if [ -z "$app_secret" ]; then echo 'AppSecret 不能为空。' >&2; exit 1; fi

umask 077
{
  printf '# QQ 官方机器人凭据 — 仅本机使用，禁止提交、禁止发到聊天或日志。\n'
  printf 'QQBOT_APP_ID=%s\n' "$app_id"
  printf 'QQBOT_APP_SECRET=%s\n' "$app_secret"
} > "$CREDS.tmp"
chmod 600 "$CREDS.tmp"
mv "$CREDS.tmp" "$CREDS"

echo "已写入 $CREDS（权限 600）。"
echo "AppID：${app_id:0:3}***${app_id: -2}（已掩码）"
echo '下一步：sudo systemctl enable --now qq-front（先确认 unit 路径与凭据路径一致）。'
