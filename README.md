# qq-muse-bridge

QQ 官方机器人 ↔ Muse 中继：**阿里云常驻前端 + 文件队列 + Muse 侧 SSH 拉取**。

Muse 本体只在自己的 VM 里生成回复；QQ 侧的收发由一台 24 小时在线的服务器（阿里云 ali-ecs）上的常驻进程负责，两边用 `inbox/` / `outbox/` 文件队列衔接。Muse 的 VM 空闲会被杀，消息先在阿里排队，等 Muse 醒来再处理。

```
QQ 用户 ── QQ 开放平台 ──▶ ali-ecs 前端 (daemon.mjs, 官方 Node.js SDK 网关)
                              │  inbox/<msg_id>.json
                              ▼
                         Muse VM ── SSH (Tailscale) 拉 inbox
                              │  生成回复
                              ▼
                         scp 推 outbox/<msg_id>.json (+ 媒体到 outbox-media/)
                              │
                              ▼
                         前端每 2 秒扫 outbox，被动回复发回 QQ ──▶ QQ 用户
```

## 部署三步

### 1. QQ 开放平台建机器人

1. 在 [QQ 开放平台](https://q.qq.com/) 创建机器人，拿到 **AppID** 与 **AppSecret**。
2. **IP 白名单**填 ali-ecs 公网 IP：`47.94.74.164`（前端服务器的出口 IP）。
3. **事件订阅**勾选 `C2C_MESSAGE_CREATE`（私聊）和 `GROUP_AT_MESSAGE_CREATE`（群 @）。
   - 想收不 @ 机器人的群全量消息，需另开群全量消息权限（本项目暂不接，只处理 @ 消息）。
4. 个人主体可用自有群（≤500 人）和开发期体验用户私聊；公开投放需要企业主体。
5. Markdown 回复（`msg_type 2`）需平台开通相应能力，未开通时只用纯文本。

### 2. ali-ecs 装前端

```bash
# 1) 装 Node 22（Ubuntu 26.04：apt 或 NodeSource，任选其一能装上 22.x 即可）
node --version   # 确认 >= 22

# 2) 拉代码、装依赖
git clone https://github.com/site-chenwei/qq-muse-bridge.git /home/qqfront/qq-muse-bridge-front
cd /home/qqfront/qq-muse-bridge-front/front
npm install   # 只装 @tencent-connect/qqbot-nodejs 1.1.0，无其他运行时依赖

# 3) 写凭据（Secret 不回显，文件 0600）
cd /home/qqfront/qq-muse-bridge-front
./tools/setup-qq-env.sh

# 4) 起 systemd 服务（先按实际路径改 front/qq-front.service 里的
#    WorkingDirectory / ExecStart / EnvironmentFile）
sudo cp front/qq-front.service /etc/systemd/system/qq-front.service
sudo systemctl daemon-reload
sudo systemctl enable --now qq-front
journalctl -u qq-front -f
```

自愈：`tools/self-heal.sh` 每分钟自检一次，unit 缺失就重装、服务挂了就拉起。
cron 示例（只做检查和恢复，不发消息）：

```cron
* * * * * /home/qqfront/qq-muse-bridge-front/tools/self-heal.sh >> /home/qqfront/qq-muse-bridge-front/logs/self-heal.log 2>&1
```

### 3. Muse 侧配 SSH + 唤醒 cron

Muse 的 VM 上已有到 ali-ecs 的 SSH（Tailscale `100.120.66.1`，用户 `root`，
密钥 `~/.ssh/id_ed25519`，`~/.ssh/known_hosts_ali`，经 `tailscale-proxy-tunnel.py`）。

```bash
# 拉新消息（--wait 长轮询，轮询本身不调模型）
node muse_client/fetch_inbox.mjs --wait 25 --local-dir ./inbox

# 推回复（媒体先传 outbox-media/，再原子落 outbox/<msg_id>.json）
node muse_client/send_reply.mjs --reply ./reply.json
```

**5 分钟唤醒 cron**：Muse VM 空闲会被杀，cron 每 5 分钟唤醒一次，醒来先拉 inbox，
有消息就处理回复；醒着时用 `--wait` 长轮询（10–25 秒一轮）接着跑。
一次唤醒维持约 6 分钟，5 分钟一次刚好首尾衔接。回复窗口是群 5 分钟 / 私聊 60 分钟，
所以拉取间隔不能比 5 分钟更稀——否则消息还没回就过期了。

## 目录结构

```
qq-muse-bridge/
├── front/
│   ├── daemon.mjs            # 前端常驻进程：SDK 网关收消息、每 2 秒扫 outbox 发回复
│   ├── lib/queue.mjs         # 纯逻辑：去重、窗口、拆分、认领、校验（daemon 与测试共用）
│   ├── package.json          # 仅依赖 @tencent-connect/qqbot-nodejs ^1.1.0
│   └── qq-front.service      # systemd 系统服务单元（ali-ecs 用）
├── muse_client/
│   ├── fetch_inbox.mjs       # SSH 拉 inbox（支持 --wait 长轮询）
│   ├── send_reply.mjs        # scp 推 outbox（媒体先传 outbox-media/）
│   └── lib/ssh.mjs           # SSH/SCP 命令构造（Tailscale 代理隧道）
├── tools/
│   ├── setup-qq-env.sh       # 交互式写凭据文件（0600，Secret 不回显）
│   └── self-heal.sh          # 每分钟自检：重装 unit / 拉起服务
├── tests/                    # node:test 离线测试（不联网）
├── CONTRACT.md               # Muse worker 必须遵守的规则
└── README.md
```

运行时目录（由 daemon 自动建，**不进 git**）：`inbox/`、`outbox/`、`outbox-media/`、
`media/`（收到的附件）、`done/`（归档，带 `.SENT/.EXPIRED/.FAILED/.INVALID/.ORPHAN` 标记）、
`failed/`（崩溃残留的认领）、`events/`、`logs/`、`credentials.env`。

## 队列格式

**inbox/&lt;msg_id&gt;.json**（前端写，Muse 读）：

```json
{
  "msg_id": "平台消息 id",
  "scene": "c2c | group",
  "event_type": "C2C_MESSAGE_CREATE",
  "user_openid": "发送者 openid",
  "sender_name": "发送者昵称",
  "group_openid": "群聊才有",
  "content": "消息文本",
  "attachments": [
    {"content_type": "image/png", "url": "平台临时 URL（会过期）",
     "filename": "x.png", "size": 12345, "local_path": "media/<msg_id>_0_x.png"}
  ],
  "asr_text": "语音的平台转写，没有为 null",
  "attachment_only": false,
  "received_at": "2026-12-10T15:00:00.000Z"
}
```

附件收到后**立即**下载到 `media/` 并记本地路径，平台临时 URL 会过期，只存 URL 不够用。

**outbox/&lt;msg_id&gt;.json**（Muse 写，前端读）：

```json
{
  "msg_id": "要回复的那条原消息 id",
  "replies": [
    {"type": "text", "content": "..."},
    {"type": "markdown", "content": "# ..."},
    {"type": "image", "file": "图.png"}
  ]
}
```

- `type`：`text`（msg_type 0）、`markdown`（msg_type 2，需平台开通）、
  `image` / `video` / `voice` / `file`（先调 `/files` 拿 `file_info` 再 msg_type 7 发；
  `file` 字段是 `outbox-media/` 里的文件名，Muse 侧先传上去）。
- 每条原消息**最多 4 条**回复，长文本按 1800 字拆分后也算在 4 条里。
- 发送失败只在 401（token 过期）时刷新重发一次，其余不自动重试，归档 `.FAILED`。
- 窗口过期（群 5 分钟 / 私聊 60 分钟，按 `received_at` 计）的不发，归档 `.EXPIRED`，
  **绝不改发主动消息**。

## 配置项

| 变量 / 参数 | 位置 | 说明 |
|---|---|---|
| `QQBOT_APP_ID` / `QQBOT_APP_SECRET` | `credentials.env`（0600）或环境变量 | QQ 开放平台凭据，Secret 永不进聊天与日志 |
| `QQ_BRIDGE_HOME` | 前端环境变量 | 仓库根目录（默认 daemon 所在目录的上一级） |
| `QQ_BRIDGE_CREDENTIALS` | 前端环境变量 | 凭据文件路径（默认 `$QQ_BRIDGE_HOME/credentials.env`） |
| `QQ_BRIDGE_HOST` / `QQ_BRIDGE_USER` | Muse 侧环境变量 | 默认 `100.120.66.1` / `root` |
| `QQ_BRIDGE_REMOTE_DIR` | Muse 侧环境变量 | 远端仓库根目录，默认 `/home/qqfront/qq-muse-bridge-front` |
| `QQ_BRIDGE_KEY` / `QQ_BRIDGE_KNOWN_HOSTS` | Muse 侧环境变量 | 默认 `~/.ssh/id_ed25519` / `~/.ssh/known_hosts_ali` |

## 测试

```bash
npm test            # 仓库根目录：node --test tests/*.test.mjs
cd front && npm test
```

离线测试覆盖：队列文件名去重、长文本拆分（≤1800 字）、回复窗口过期判定、
每消息最多 4 条、outbox 认领（先改名再发送），外加 SSH 命令构造与凭据解析。

## 已知限制

- **单前端实例**：QQ 网关一个 bot 只允许一个在线会话，别起两个 daemon。
- **Markdown 需平台开通**，否则 `msg_type 2` 会被平台拒绝（那条回复归档 `.FAILED`，其余照常）。
- **普通文件发送（`file_type 4`）看平台是否开放**：未开放时文件类回复发不出去，归档 `.FAILED`。
- **Muse VM 睡眠时消息排队**：前端常驻收信不丢，但回复要等 Muse 醒来；群消息 5 分钟窗口内没醒就过期不补。
- **频道 / 频道私信暂不接**：只处理私聊 `C2C_MESSAGE_CREATE` 和群 @ `GROUP_AT_MESSAGE_CREATE`。
- **主动消息不用**：本项目只做被动回复，不发 `proactive/`；私聊主动每天每人 2 条配额，不碰。
- **断线重连靠 SDK**：网关 Resume / 重连由 `@tencent-connect/qqbot-nodejs` 内部处理；
  进程崩溃残留的认领重启后归入 `failed/`，不重发。
