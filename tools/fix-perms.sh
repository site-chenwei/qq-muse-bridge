#!/bin/bash
# fix-perms.sh — 服务器端兜底：每分钟修正 outbox/outbox-media 的属主与权限。
# 背景：scp 以 root 落盘的文件常是 640 root:root，daemon 以 qqfront 跑会 EACCES
# 读不到，直接归档 INVALID。send_reply.mjs 里已有 chown+校验，这里是第二道防线：
# 即使以后换了别的推送方、忘了修权限，1 分钟内也会被修正，daemon 下一轮扫描就能发出。
# 只动非 dot 文件（dot 开头的是传输中的临时文件，daemon 本来就会跳过；改了也无害）。
# 只修正属主不是 qqfront 或 others 不可读的文件，已正确的跳过。
set -euo pipefail
BASE="${QQ_BRIDGE_HOME:-/home/qqfront/qq-muse-bridge}"
find "$BASE/outbox" "$BASE/outbox-media" -type f ! -name '.*' \
  \( ! -user qqfront -o ! -perm -004 \) \
  -exec chown qqfront:qqfront {} + \
  -exec chmod 644 {} + 2>/dev/null || true
