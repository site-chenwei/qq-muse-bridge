// queue.mjs — 纯逻辑：收件去重、回复窗口、文本拆分、outbox 认领与校验。
// 不依赖任何网络或 SDK，daemon.mjs 和 tests/ 共用这份实现。

import { promises as fs } from 'node:fs';
import path from 'node:path';

export const MAX_REPLIES_PER_MESSAGE = 4;
export const MAX_TEXT_CHUNK = 1800;

/** QQ 被动回复窗口（毫秒）：私聊 60 分钟，群聊 5 分钟。 */
export const REPLY_WINDOW_MS = Object.freeze({
  c2c: 60 * 60 * 1000,
  group: 5 * 60 * 1000,
});

export const ARCHIVE_MARKERS = Object.freeze({
  SENT: 'SENT',
  EXPIRED: 'EXPIRED',
  FAILED: 'FAILED',
  INVALID: 'INVALID',
  ORPHAN: 'ORPHAN',
});

/**
 * inbox/outbox 文件名只允许平台消息 id 的安全字符，防止路径穿越。
 * 真实 QQ 消息 id 形如 ROBOT1.0_<base64>.<段>!，含 . _ - !，都在允许集内；
 * 只禁 / \ 和控制字符，文件名本身不可能穿越目录。
 */
export function isSafeMsgId(id) {
  return typeof id === 'string'
    && id.length >= 1 && id.length <= 128
    && /^[A-Za-z0-9][A-Za-z0-9._!-]{0,127}$/.test(id)
    && id !== '.' && id !== '..';
}

export function inboxFileName(msgId) {
  return `${msgId}.json`;
}

export function outboxFileName(msgId) {
  return `${msgId}.json`;
}

/** 认领文件名：点号开头（ls 默认不扫），带 pid，崩溃残留可识别。 */
export function claimFileName(msgId, pid) {
  return `.${msgId}.claim-${pid}.json`;
}

export function isClaimFile(name) {
  return name.startsWith('.') && name.includes('.claim-') && name.endsWith('.json');
}

/**
 * 原子认领 outbox 文件：rename 成 .<msg_id>.claim-<pid>.json。
 * 认领失败（文件已被别的进程/上一轮认领）抛错，调用方跳过。
 */
export async function claimOutboxFile(outboxDir, msgId, pid) {
  const src = path.join(outboxDir, outboxFileName(msgId));
  const claimPath = path.join(outboxDir, claimFileName(msgId, pid));
  await fs.rename(src, claimPath);
  return claimPath;
}

/** 归档文件名：done/<msg_id>.json.<标记> / done/<msg_id>.outbox.json.<标记> */
export function archiveFileName(msgId, marker, kind = 'inbox') {
  return kind === 'outbox' ? `${msgId}.outbox.json.${marker}` : `${msgId}.json.${marker}`;
}

/** 去重键：同一条平台消息只按 (scene, msg_id) 认一次。 */
export function dedupKey(scene, msgId) {
  return `${scene}:${msgId}`;
}

export function makeSeenSet() {
  return new Set();
}

export function hasSeen(seen, scene, msgId) {
  return seen.has(dedupKey(scene, msgId));
}

export function markSeen(seen, scene, msgId) {
  seen.add(dedupKey(scene, msgId));
}

/**
 * 回复窗口是否已过期。按 inbox 记录的 received_at（ISO 时间）计时。
 * scene 未知时按最严的群聊窗口（5 分钟）算；received_at 解析失败视为过期。
 */
export function isExpired(record, nowMs = Date.now()) {
  const received = Date.parse(record?.received_at);
  if (Number.isNaN(received)) return true;
  const windowMs = REPLY_WINDOW_MS[record?.scene] ?? REPLY_WINDOW_MS.group;
  return nowMs - received >= windowMs;
}

export function remainingWindowMs(record, nowMs = Date.now()) {
  const received = Date.parse(record?.received_at);
  if (Number.isNaN(received)) return 0;
  const windowMs = REPLY_WINDOW_MS[record?.scene] ?? REPLY_WINDOW_MS.group;
  return Math.max(0, windowMs - (nowMs - received));
}

/**
 * 长文本按段落 / 句子拆分，每段不超过 maxLen 字符。
 * 优先在段落边界断，其次在句末标点（。！？；.!?;\n）后断，最后才硬切。
 * 空文本返回 []；短文本原样返回一段。
 */
export function splitText(text, maxLen = MAX_TEXT_CHUNK) {
  if (typeof text !== 'string' || text.length === 0) return [];
  if (text.length <= maxLen) return [text];
  const chunks = [];
  let rest = text;
  while (rest.length > maxLen) {
    const window = rest.slice(0, maxLen + 1);
    // 1) 段落边界：最后一个换行
    let cut = window.lastIndexOf('\n');
    // 2) 句末标点后
    if (cut < maxLen * 0.5) {
      const m = window.match(/.*[。！？；.!?;](?=\s|$)/s);
      if (m) cut = m[0].length;
    }
    // 3) 空格边界
    if (cut < maxLen * 0.5) {
      const sp = window.lastIndexOf(' ');
      if (sp > maxLen * 0.5) cut = sp + 1;
    }
    // 4) 硬切
    if (cut < 1) cut = maxLen;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

export const REPLY_TYPES = Object.freeze(['text', 'markdown', 'image', 'video', 'voice', 'file']);

/** 把 outbox 的 replies 展开成实际要发送的条目：文本/Markdown 按 1800 字拆分，媒体不动。 */
export function expandReplies(replies) {
  const out = [];
  for (const r of replies ?? []) {
    if (r.type === 'text' || r.type === 'markdown') {
      for (const chunk of splitText(r.content ?? '')) {
        out.push({ type: r.type, content: chunk });
      }
    } else {
      out.push(r);
    }
  }
  return out;
}

/**
 * 校验 outbox 文件。返回 { ok, reason? }。
 * 规则：replies 非空数组；类型合法；文本/Markdown 有内容；媒体带 file；
 * 展开（拆分后）总条数不超过每消息 4 条。
 */
export function validateOutbox(outbox) {
  if (!outbox || typeof outbox !== 'object') return { ok: false, reason: 'outbox 不是对象' };
  if (!isSafeMsgId(outbox.msg_id)) return { ok: false, reason: 'msg_id 非法' };
  if (!Array.isArray(outbox.replies) || outbox.replies.length === 0) {
    return { ok: false, reason: 'replies 为空' };
  }
  for (const r of outbox.replies) {
    if (!r || !REPLY_TYPES.includes(r.type)) return { ok: false, reason: `未知回复类型: ${r?.type}` };
    if ((r.type === 'text' || r.type === 'markdown') && typeof r.content !== 'string') {
      return { ok: false, reason: `${r.type} 缺少 content` };
    }
    if (['image', 'video', 'voice', 'file'].includes(r.type) && typeof r.file !== 'string') {
      return { ok: false, reason: `${r.type} 缺少 file` };
    }
  }
  const expanded = expandReplies(outbox.replies);
  if (expanded.length === 0) return { ok: false, reason: '展开后无可发送内容' };
  if (expanded.length > MAX_REPLIES_PER_MESSAGE) {
    return { ok: false, reason: `展开后 ${expanded.length} 条，超过每消息 ${MAX_REPLIES_PER_MESSAGE} 条上限` };
  }
  return { ok: true, expanded };
}

/** 附件文件名消毒：只留安全字符，防目录穿越。 */
export function sanitizeFileName(name, fallback = 'attachment') {
  const base = String(name ?? '').split(/[\\/]/).pop().trim().replace(/[^\w.\-]+/g, '_');
  return base && base !== '.' && base !== '..' ? base.slice(0, 120) : fallback;
}

/** 解析 credentials.env 文本（KEY=VALUE，每行一个），不做 shell 求值。 */
export function parseCredentialsEnv(text) {
  const out = {};
  for (const line of String(text ?? '').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 1) continue;
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[t.slice(0, eq).trim()] = v;
  }
  return out;
}

/** 日志用：AppID 只露头尾，Secret 永不输出。 */
export function maskAppId(appId) {
  const s = String(appId ?? '');
  if (s.length <= 5) return '***';
  return `${s.slice(0, 3)}***${s.slice(-2)}`;
}
