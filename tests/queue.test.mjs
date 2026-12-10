// queue.test.mjs — 离线单元测试：去重、窗口、拆分、上限、认领、归档命名。
// 不联网，不调 QQ API。
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ARCHIVE_MARKERS,
  archiveFileName,
  claimFileName,
  claimOutboxFile,
  dedupKey,
  expandReplies,
  hasSeen,
  isClaimFile,
  isExpired,
  isSafeMsgId,
  makeSeenSet,
  markSeen,
  maskAppId,
  parseCredentialsEnv,
  remainingWindowMs,
  sanitizeFileName,
  splitText,
  validateOutbox,
} from '../front/lib/queue.mjs';

test('去重：同一 (scene, msg_id) 只认一次，不同 scene 互不干扰', () => {
  const seen = makeSeenSet();
  assert.equal(hasSeen(seen, 'c2c', 'abc123'), false);
  markSeen(seen, 'c2c', 'abc123');
  assert.equal(hasSeen(seen, 'c2c', 'abc123'), true);
  assert.equal(hasSeen(seen, 'group', 'abc123'), false); // 同 id 不同场景是另一条
  assert.equal(dedupKey('c2c', 'x'), 'c2c:x');
});

test('窗口：群 5 分钟、私聊 60 分钟，过期判定按 received_at 计', () => {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  assert.equal(isExpired({ scene: 'group', received_at: iso(now - 4 * 60_000) }, now), false);
  assert.equal(isExpired({ scene: 'group', received_at: iso(now - 5 * 60_000) }, now), true);
  assert.equal(isExpired({ scene: 'group', received_at: iso(now - 6 * 60_000) }, now), true);
  assert.equal(isExpired({ scene: 'c2c', received_at: iso(now - 59 * 60_000) }, now), false);
  assert.equal(isExpired({ scene: 'c2c', received_at: iso(now - 61 * 60_000) }, now), true);
  assert.equal(isExpired({ scene: 'c2c', received_at: 'not-a-date' }, now), true); // 解析失败视为过期
  assert.equal(isExpired({ scene: 'weird', received_at: iso(now - 6 * 60_000) }, now), true); // 未知场景按最严 5 分钟
  assert.equal(remainingWindowMs({ scene: 'group', received_at: iso(now - 60_000) }, now) > 0, true);
  assert.equal(remainingWindowMs({ scene: 'group', received_at: iso(now - 6 * 60_000) }, now), 0);
});

test('拆分：短文本不动；长文本按句末拆，每段 ≤1800 且内容不丢', () => {
  assert.deepEqual(splitText('hello'), ['hello']);
  assert.deepEqual(splitText(''), []);
  const sentence = '这是一句测试。';
  const long = sentence.repeat(500); // 3500 字
  const chunks = splitText(long);
  assert.ok(chunks.length >= 2);
  for (const c of chunks) assert.ok(c.length <= 1800, `chunk ${c.length} 超限`);
  assert.equal(chunks.join(''), long); // 无空格文本拼接后与原文一致
  const hard = 'a'.repeat(4000);
  assert.deepEqual(splitText(hard).map((c) => c.length), [1800, 1800, 400]); // 无断点时硬切
  const paras = Array.from({ length: 30 }, (_, i) => `第${i}段内容。`).join('\n');
  const pChunks = splitText(paras);
  for (const c of pChunks) assert.ok(c.length <= 1800);
  assert.equal(pChunks.join('\n'), paras);
});

test('上限：每消息最多 4 条，拆分后也算', () => {
  const ok4 = validateOutbox({ msg_id: 'm1', replies: [
    { type: 'text', content: 'a' }, { type: 'text', content: 'b' },
    { type: 'markdown', content: '# c' }, { type: 'image', file: 'x.png' },
  ] });
  assert.equal(ok4.ok, true);
  assert.equal(ok4.expanded.length, 4);

  const over5 = validateOutbox({ msg_id: 'm1', replies: Array.from({ length: 5 }, () => ({ type: 'text', content: 'a' })) });
  assert.equal(over5.ok, false);

  // 一条 3500 字文本拆成 2 段，再加 3 条 = 5 条展开，超限
  const overSplit = validateOutbox({ msg_id: 'm1', replies: [
    { type: 'text', content: '这是一句测试。'.repeat(500) },
    { type: 'text', content: 'a' }, { type: 'text', content: 'b' }, { type: 'text', content: 'c' },
  ] });
  assert.equal(overSplit.ok, false);
  assert.equal(validateOutbox({ msg_id: 'm1', replies: [] }).ok, false);
  assert.equal(validateOutbox({ msg_id: 'm1', replies: [{ type: 'sticker' }] }).ok, false);
  assert.equal(validateOutbox({ msg_id: 'm1', replies: [{ type: 'image' }] }).ok, false); // 媒体缺 file
  assert.equal(validateOutbox({ msg_id: '../evil', replies: [{ type: 'text', content: 'a' }] }).ok, false);
  assert.equal(validateOutbox({ msg_id: 'm1', replies: [{ type: 'text' }] }).ok, false);
  const expanded = expandReplies([{ type: 'text', content: '这是一句测试。'.repeat(500) }]);
  assert.equal(expanded.length, 2);
});

test('认领：先改名再发送；重复认领失败；崩溃残留可识别', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-outbox-'));
  try {
    const msgId = 'msg-claim-1';
    await fs.writeFile(path.join(dir, `${msgId}.json`), '{"msg_id":"msg-claim-1"}');
    const claimPath = await claimOutboxFile(dir, msgId, 12345);
    assert.equal(path.basename(claimPath), `.${msgId}.claim-12345.json`);
    assert.equal(await fs.stat(path.join(dir, `${msgId}.json`)).then(() => true, () => false), false);
    assert.equal(await fs.stat(claimPath).then(() => true, () => false), true);
    assert.equal(isClaimFile(path.basename(claimPath)), true);
    assert.equal(isClaimFile(`${msgId}.json`), false);
    // 原文件已不在，第二次认领必须失败（防重发）
    await assert.rejects(() => claimOutboxFile(dir, msgId, 99999));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('归档命名与安全 id', () => {
  assert.equal(archiveFileName('m1', ARCHIVE_MARKERS.SENT), 'm1.json.SENT');
  assert.equal(archiveFileName('m1', ARCHIVE_MARKERS.EXPIRED, 'outbox'), 'm1.outbox.json.EXPIRED');
  assert.equal(archiveFileName('m1', ARCHIVE_MARKERS.FAILED, 'outbox'), 'm1.outbox.json.FAILED');
  assert.equal(claimFileName('m1', 7), '.m1.claim-7.json');
  assert.equal(isSafeMsgId('abc-123_X.9'), true);
  // 真实 QQ 私聊消息 id 的形状（含 ! 结尾）：之前只因 ! 就被丢掉（用合成 id，不用真实消息 id）
  assert.equal(isSafeMsgId('ROBOT1.0_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.Wl-sLP-ZQpRmBmM!'), true);
  assert.equal(isSafeMsgId('../etc/passwd'), false);
  assert.equal(isSafeMsgId('a/b'), false);
  assert.equal(isSafeMsgId('a\\b'), false);
  assert.equal(isSafeMsgId('.hidden'), false);
  assert.equal(isSafeMsgId(''), false);
  assert.equal(sanitizeFileName('../../evil.png'), 'evil.png');
  assert.equal(sanitizeFileName('a/b\\c d.png'), 'c_d.png'); // 只取最后一段，空格变下划线
});

test('凭据解析与掩码：Secret 永不进日志格式', () => {
  const env = parseCredentialsEnv('# 注释\nQQBOT_APP_ID=123456\nQQBOT_APP_SECRET="s3cr3t"\n');
  assert.equal(env.QQBOT_APP_ID, '123456');
  assert.equal(env.QQBOT_APP_SECRET, 's3cr3t');
  assert.equal(maskAppId('123456789'), '123***89');
  assert.equal(maskAppId('123'), '***');
});
