// daemon.mjs — QQ 官方机器人前端常驻进程（跑在 jp-ecs 上）。
//
// 只做收发，不管回复内容：
//   收：SDK WebSocket 网关 -> 原子写入 inbox/<msg_id>.json
//   发：每 2 秒扫 outbox/，认领后按被动回复发回 QQ，归档到 done/
// 回复内容由 Muse 侧生成后经 SSH 推到 outbox/。本进程不调任何 LLM。
// 凭据只从凭据文件读，日志里永不出现 Secret。

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { QQBot, MsgType, MediaFileType } from '@tencent-connect/qqbot-nodejs';
import {
  ARCHIVE_MARKERS,
  archiveFileName,
  claimOutboxFile,
  inboxFileName,
  isClaimFile,
  isExpired,
  isSafeMsgId,
  maskAppId,
  outboxFileName,
  parseCredentialsEnv,
  sanitizeFileName,
  validateOutbox,
} from './lib/queue.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = path.resolve(process.env.QQ_BRIDGE_HOME || path.join(__dirname, '..'));
const DIRS = {
  inbox: path.join(BASE, 'inbox'),
  outbox: path.join(BASE, 'outbox'),
  outboxMedia: path.join(BASE, 'outbox-media'),
  media: path.join(BASE, 'media'),
  done: path.join(BASE, 'done'),
  failed: path.join(BASE, 'failed'),
  events: path.join(BASE, 'events'),
  logs: path.join(BASE, 'logs'),
};
const OUTBOX_SCAN_MS = 2000;
const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024; // 100 MB
const DOWNLOAD_TIMEOUT_MS = 30_000;

function log(level, msg, extra) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    msg,
    ...(extra ?? {}),
  });
  // eslint-disable-next-line no-console
  console.log(line);
}

async function ensureDirs() {
  for (const d of Object.values(DIRS)) await fs.mkdir(d, { recursive: true });
}

async function loadCredentials() {
  const credPath = process.env.QQ_BRIDGE_CREDENTIALS || path.join(BASE, 'credentials.env');
  let text;
  try {
    text = await fs.readFile(credPath, 'utf8');
  } catch {
    throw new Error(`凭据文件缺失: ${credPath}（用 tools/setup-qq-env.sh 生成）`);
  }
  const env = parseCredentialsEnv(text);
  const appId = env.QQBOT_APP_ID || process.env.QQBOT_APP_ID || '';
  const appSecret = env.QQBOT_APP_SECRET || process.env.QQBOT_APP_SECRET || '';
  if (!appId || !appSecret) throw new Error('凭据文件缺少 QQBOT_APP_ID 或 QQBOT_APP_SECRET');
  return { appId, appSecret, credPath };
}

/** 启动时：上次崩溃残留的认领文件移入 failed/，绝不重发。 */
async function sweepStaleClaims() {
  const entries = await fs.readdir(DIRS.outbox);
  for (const name of entries) {
    if (!isClaimFile(name)) continue;
    const src = path.join(DIRS.outbox, name);
    const dst = path.join(DIRS.failed, name);
    await fs.rename(src, dst).catch(() => {});
    log('warn', 'stale claim moved to failed/', { file: name });
  }
}

function contentTypeToFileType(contentType) {
  const ct = String(contentType ?? '').toLowerCase();
  if (ct.startsWith('image/')) return MediaFileType.IMAGE;
  if (ct.startsWith('video/')) return MediaFileType.VIDEO;
  if (ct.startsWith('audio/')) return MediaFileType.VOICE;
  return MediaFileType.FILE;
}

/** 附件收到后立即下载到 media/（平台临时 URL 会过期），只把本地路径记进 inbox 记录。 */
async function downloadAttachment(att, msgId, index) {
  const url = att.voice_wav_url || att.url;
  if (!url || !/^https:\/\//.test(url)) return { ...att, local_path: null, download_error: 'no https url' };
  const filename = sanitizeFileName(att.filename || `att-${index}`, `att-${index}`);
  const localName = `${msgId}_${index}_${filename}`;
  const localPath = path.join(DIRS.media, localName);
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MAX_ATTACHMENT_BYTES) throw new Error('attachment too large');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_ATTACHMENT_BYTES) throw new Error('attachment too large');
    await fs.writeFile(localPath, buf);
    return { ...att, url, local_path: localPath, size: buf.length };
  } catch (err) {
    log('warn', 'attachment download failed', { msg_id: msgId, index, error: String(err?.message ?? err) });
    return { ...att, url, local_path: null, download_error: String(err?.message ?? err) };
  }
}

/** 原子写 inbox：先写临时文件再 rename，避免 Muse 侧读到半截文件。 */
async function writeInboxRecord(record) {
  const finalPath = path.join(DIRS.inbox, inboxFileName(record.msg_id));
  const tmpPath = path.join(DIRS.inbox, `.${record.msg_id}.tmp-${process.pid}`);
  await fs.writeFile(tmpPath, JSON.stringify(record, null, 2), 'utf8');
  await fs.rename(tmpPath, finalPath);
}

function buildInboxRecord(msg, attachments, asrText) {
  const scene = msg.kind === 'group' ? 'group' : 'c2c';
  return {
    msg_id: msg.messageId,
    scene,
    event_type: msg.rawEventType,
    user_openid: msg.author?.id ?? '',
    sender_name: msg.author?.name ?? '',
    ...(scene === 'group' ? { group_openid: msg.groupOpenid ?? '' } : {}),
    content: msg.content ?? '',
    attachments,
    asr_text: asrText,
    attachment_only: !msg.content && attachments.length > 0,
    received_at: new Date().toISOString(),
  };
}

/** id 非法也不丢消息：把原始事件存到 events/，以后能找回、能重放。 */
async function saveUnsafeEvent(msg) {
  const name = `unsafe-${Date.now()}-${Math.floor(Math.random() * 1e6)}.json`;
  const rec = {
    msg_id: msg.messageId ?? null,
    kind: msg.kind ?? null,
    content: msg.content ?? '',
    author_id: msg.author?.id ?? '',
    raw_event_type: msg.rawEventType ?? '',
    saved_at: new Date().toISOString(),
  };
  await fs.writeFile(path.join(DIRS.events, name), JSON.stringify(rec, null, 2), 'utf8');
  return name;
}

async function handleInbound(bot, msg, seen) {
  if (msg.kind !== 'c2c' && msg.kind !== 'group') return; // 频道等场景暂不入箱
  if (msg.author?.isBot) return;
  if (!isSafeMsgId(msg.messageId)) {
    const saved = await saveUnsafeEvent(msg).catch(() => null);
    log('warn', 'unsafe id, event archived instead of dropped', {
      scene: msg.kind,
      id_head: String(msg.messageId ?? '').slice(0, 20),
      id_len: String(msg.messageId ?? '').length,
      file: saved,
    });
    return;
  }
  const scene = msg.kind;
  const key = `${scene}:${msg.messageId}`;
  if (seen.has(key)) return; // 平台重复投递
  const inboxPath = path.join(DIRS.inbox, inboxFileName(msg.messageId));
  const archived = await fs.readdir(DIRS.done).then((f) => f.some((n) => n.startsWith(`${msg.messageId}.json.`))).catch(() => false);
  if (archived) {
    seen.add(key);
    return;
  }
  seen.add(key);

  const rawAtts = msg.attachments ?? [];
  const attachments = [];
  let asrText = null;
  for (let i = 0; i < rawAtts.length; i++) {
    const att = rawAtts[i];
    if (att.asr_refer_text && asrText === null) asrText = att.asr_refer_text;
    attachments.push(await downloadAttachment(att, msg.messageId, i));
  }
  // msg_elements 里也可能带附件（引用消息等），一并收录
  for (const el of msg.msgElements ?? []) {
    for (const att of el.attachments ?? []) {
      if (att.asr_refer_text && asrText === null) asrText = att.asr_refer_text;
      attachments.push(await downloadAttachment(att, msg.messageId, attachments.length));
    }
  }

  const record = buildInboxRecord(msg, attachments, asrText);
  await writeInboxRecord(record);
  log('info', 'inbox', {
    msg_id: record.msg_id,
    scene,
    chars: record.content.length,
    attachments: attachments.length,
    asr: asrText !== null,
  });

  // 私聊先给一个正在输入的即时反馈（尽力而为，失败不影响入箱）
  if (scene === 'c2c' && msg.replyTarget) {
    bot.sendTyping(msg.replyTarget).catch(() => {});
  }
}

async function archive(msgId, marker, { inbox = true, claimPath = null } = {}) {
  const jobs = [];
  if (inbox) {
    jobs.push(
      fs.rename(path.join(DIRS.inbox, inboxFileName(msgId)), path.join(DIRS.done, archiveFileName(msgId, marker, 'inbox'))).catch(() => {}),
    );
  }
  if (claimPath) {
    jobs.push(fs.rename(claimPath, path.join(DIRS.done, archiveFileName(msgId, marker, 'outbox'))).catch(() => {}));
  }
  await Promise.all(jobs);
}

const OUTBOUND_FILE_TYPE = Object.freeze({
  image: MediaFileType.IMAGE,
  video: MediaFileType.VIDEO,
  voice: MediaFileType.VOICE,
  file: MediaFileType.FILE,
});

/** 发一条展开后的回复。401 只刷新 token 重发一次，其余错误直接抛。 */
async function sendOne(bot, target, part, outboxMediaDir) {
  try {
    return await sendOneInner(bot, target, part, outboxMediaDir);
  } catch (err) {
    if (err?.httpStatus === 401 || err?.name === 'ApiError' && err.httpStatus === 401) {
      log('warn', 'token expired (401), refreshing once', { msg_id: target.msgId });
      await bot.api.getToken();
      return sendOneInner(bot, target, part, outboxMediaDir);
    }
    throw err;
  }
}

async function sendOneInner(bot, target, part, outboxMediaDir) {
  if (part.type === 'text') {
    return bot.send({ target, msgType: MsgType.TEXT, content: part.content });
  }
  if (part.type === 'markdown') {
    return bot.send({ target, msgType: MsgType.MARKDOWN, markdown: { content: part.content } });
  }
  // 媒体：先调 /files 拿 file_info，再 msg_type 7 发。只从 outbox-media/ 取文件。
  const fileType = OUTBOUND_FILE_TYPE[part.type];
  const localPath = path.join(outboxMediaDir, sanitizeFileName(part.file));
  const up = await bot.uploadMedia({ target, fileType, localPath, srvSendMsg: false });
  return bot.send({ target, msgType: MsgType.MEDIA, media: { file_info: up.file_info } });
}

async function handleOutboxFile(bot, claimPath) {
  const msgId = path.basename(claimPath).slice(1).split('.claim-')[0];
  let outbox;
  try {
    outbox = JSON.parse(await fs.readFile(claimPath, 'utf8'));
  } catch (err) {
    log('warn', 'outbox unreadable, archiving INVALID', { file: path.basename(claimPath), error: String(err?.message ?? err) });
    await archive(msgId, ARCHIVE_MARKERS.INVALID, { inbox: false, claimPath });
    return;
  }

  const inboxPath = path.join(DIRS.inbox, inboxFileName(msgId));
  let record = null;
  try {
    record = JSON.parse(await fs.readFile(inboxPath, 'utf8'));
  } catch {
    log('warn', 'outbox orphan (no inbox record)', { msg_id: msgId });
    await archive(msgId, ARCHIVE_MARKERS.ORPHAN, { inbox: false, claimPath });
    return;
  }

  if (isExpired(record)) {
    log('info', 'reply window expired, not sending', { msg_id: msgId, scene: record.scene });
    await archive(msgId, ARCHIVE_MARKERS.EXPIRED, { inbox: true, claimPath });
    return;
  }

  const check = validateOutbox(outbox);
  if (!check.ok) {
    log('warn', 'outbox invalid', { msg_id: msgId, reason: check.reason });
    await archive(msgId, ARCHIVE_MARKERS.INVALID, { inbox: true, claimPath });
    return;
  }

  const target = {
    scope: record.scene,
    targetId: record.scene === 'group' ? record.group_openid : record.user_openid,
    msgId: record.msg_id,
  };
  try {
    for (const part of check.expanded) {
      await sendOne(bot, target, part, DIRS.outboxMedia);
    }
    log('info', 'sent', { msg_id: msgId, scene: record.scene, parts: check.expanded.length });
    await archive(msgId, ARCHIVE_MARKERS.SENT, { inbox: true, claimPath });
  } catch (err) {
    log('error', 'send failed, archiving FAILED (no auto retry)', {
      msg_id: msgId,
      error: String(err?.message ?? err),
      httpStatus: err?.httpStatus ?? null,
    });
    await archive(msgId, ARCHIVE_MARKERS.FAILED, { inbox: true, claimPath });
  }
}

/** 扫 outbox/：先改名认领再发送，防两个进程/两轮扫描重复发。 */
async function scanOutbox(bot) {
  let entries;
  try {
    entries = await fs.readdir(DIRS.outbox);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    let claimPath;
    try {
      claimPath = await claimOutboxFile(DIRS.outbox, name.slice(0, -5), process.pid);
    } catch {
      continue; // 已被认领或消失，跳过
    }
    await handleOutboxFile(bot, claimPath);
  }
}

async function main() {
  await ensureDirs();
  const { appId, appSecret } = await loadCredentials();
  await sweepStaleClaims();

  const bot = new QQBot({
    appId,
    appSecret,
    logger: {
      debug: (m, ...a) => log('debug', String(m), a.length ? { args: a.map(String) } : undefined),
      info: (m) => log('info', `[sdk] ${m}`),
      warn: (m) => log('warn', `[sdk] ${m}`),
      error: (m) => log('error', `[sdk] ${m}`),
    },
  });

  const seen = new Set();
  bot.on('message', async (_ctx, msg) => {
    try {
      await handleInbound(bot, msg, seen);
    } catch (err) {
      log('error', 'inbound handling failed', { error: String(err?.message ?? err) });
    }
  });
  bot.on('error', (err) => log('error', 'sdk error', { error: String(err?.message ?? err) }));
  bot.on('disconnected', (e) => log('warn', 'gateway disconnected', { reason: String(e?.reason ?? e ?? '') }));
  bot.on('resumed', () => log('info', 'gateway resumed'));
  bot.on('ready', () => log('info', 'gateway ready', { app_id: maskAppId(appId) }));

  const timer = setInterval(() => {
    scanOutbox(bot).catch((err) => log('error', 'outbox scan failed', { error: String(err?.message ?? err) }));
  }, OUTBOX_SCAN_MS);
  timer.unref();

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    bot.stop();
    log('info', 'daemon stopped');
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  log('info', 'daemon starting', { app_id: maskAppId(appId), base: BASE });
  await bot.start(); // SDK 内部负责心跳 / Resume / 重连；致命错误会 reject
  log('info', 'daemon exited (bot.start resolved)');
}

main().catch((err) => {
  log('error', 'fatal', { error: String(err?.message ?? err) });
  process.exit(1);
});
