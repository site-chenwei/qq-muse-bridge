// send_reply.mjs — Muse 侧把回复 JSON 推到前端服务器的 outbox/。
// 媒体先推到远端 outbox-media/，再把回复文件原子落到 outbox/<msg_id>.json。
// 只做传输与校验，不调模型。用法：
//   node muse_client/send_reply.mjs --reply <回复 JSON 文件>
//       [--host 100.101.58.63] [--user root] [--remote-dir /home/qqfront/qq-muse-bridge]
// 回复 JSON 格式：{"msg_id": "...", "replies": [
//   {"type": "text", "content": "..."},
//   {"type": "markdown", "content": "..."},
//   {"type": "image"|"video"|"voice"|"file", "file": "<本地媒体路径>"}
// ]}
// 校验：展开（长文本拆分后）不超过每消息 4 条；媒体文件必须本地存在。
// 输出：stdout 一行 JSON {"msg_id": "...", "parts": N, "media": [...]}；日志走 stderr。

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildScpCommand, buildSshCommand, run, sshOptions, sshTarget, DEFAULTS } from './lib/ssh.mjs';
import { isSafeMsgId, sanitizeFileName, validateOutbox } from '../front/lib/queue.mjs';

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--reply') o.reply = argv[++i];
    else if (a === '--host') o.host = argv[++i];
    else if (a === '--user') o.user = argv[++i];
    else if (a === '--known-hosts') o.knownHosts = argv[++i];
    else if (a === '--remote-dir') o.remoteDir = argv[++i];
    else if (a === '--remote-owner') o.remoteOwner = argv[++i];
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`未知参数: ${a}`);
  }
  return o;
}

const HELP = `send_reply.mjs — 把回复推到前端服务器的 outbox/
选项：
  --reply <文件>         回复 JSON（必填）
  --host <ip>            默认 ${DEFAULTS.host}
  --user <user>          默认 ${DEFAULTS.user}
  --known-hosts <path>   默认按 --host 自动选（jp 用 known_hosts_jp，ali 用 known_hosts_ali）
  --remote-dir <path>    远端仓库根目录，默认 ${DEFAULTS.remoteDir}
  --remote-owner <u:g>   远端文件属主，默认 qqfront:qqfront（daemon 以 qqfront 跑，
                         scp 以 root 落盘的文件必须改属主+放开可读，否则 daemon 读不到）`;

async function scpTo(o, localPath, remotePath) {
  const [cmd, ...args] = buildScpCommand(o, [localPath], `${sshTarget(o)}:${remotePath}`);
  const r = await run(cmd, args);
  if (r.code !== 0) throw new Error(`scp ${path.basename(localPath)} 失败: ${r.stderr.trim()}`);
}

async function sshRun(o, remoteCommand) {
  const [cmd, ...args] = buildSshCommand(o, [remoteCommand]);
  const r = await run(cmd, args);
  if (r.code !== 0) throw new Error(`ssh 失败: ${r.stderr.trim()}`);
  return r.stdout;
}

/**
 * 远端文件改属主并放开可读：scp 是以 root 落盘的，umask 常让文件成 640 root:root，
 * daemon 以 qqfront 跑会 EACCES 读不到，直接归档 INVALID。属主为空时跳过。
 */
export function fixupCommand(owner, remotePath) {
  if (!owner) return null;
  if (!/^[A-Za-z0-9_.-]+(:[A-Za-z0-9_.-]+)?$/.test(owner)) throw new Error(`remote-owner 非法: ${owner}`);
  if (!/^\/[^\s;|&$`\\]+$/.test(remotePath)) throw new Error(`远端路径非法: ${remotePath}`);
  return `chown ${owner} ${remotePath} && chmod 644 ${remotePath}`;
}

async function fixupRemoteFile(o, owner, remotePath) {
  const cmd = fixupAndVerifyCommand(owner, remotePath);
  if (cmd) await sshRun(o, cmd);
}

/**
 * 改属主+放开可读+以 daemon 身份试读，一次 ssh 做完。
 * 之前是 fixup、verify、mv 各一次 ssh，穿过代理隧道每次往返 2~7 秒，
 * 一条回复光推送就要 3 次往返；现在合并成 1 次。
 */
export function fixupAndVerifyCommand(owner, remotePath) {
  const fixup = fixupCommand(owner, remotePath);
  if (!fixup) return null;
  const user = String(owner ?? '').split(':')[0];
  if (!user) return fixup;
  return `${fixup} && sudo -u ${user} head -c 1 ${remotePath} >/dev/null`;
}

/** 远端 done/ 里已有该消息的 SENT/ORPHAN 归档，说明回复已发出或已判重，直接跳过不重推。 */
async function alreadyArchivedRemotely(o, remoteDir, msgId) {
  const out = await sshRun(o, `ls -1 ${remoteDir}/done/ 2>/dev/null || true`);
  const names = new Set(out.split('\n').map((n) => n.trim()));
  return (
    names.has(`${msgId}.json.SENT`) ||
    names.has(`${msgId}.outbox.json.SENT`) ||
    names.has(`${msgId}.outbox.json.ORPHAN`)
  );
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    // eslint-disable-next-line no-console
    console.log(HELP);
    process.exit(0);
  }
  if (!o.reply) throw new Error('缺少 --reply <回复 JSON 文件>');
  const host = o.host ?? process.env.QQ_BRIDGE_HOST ?? DEFAULTS.host;
  const user = o.user ?? process.env.QQ_BRIDGE_USER ?? DEFAULTS.user;
  const remoteDir = o.remoteDir ?? process.env.QQ_BRIDGE_REMOTE_DIR ?? DEFAULTS.remoteDir;
  const remoteOwner = o.remoteOwner ?? process.env.QQ_BRIDGE_REMOTE_OWNER ?? 'qqfront:qqfront';
  const opts = sshOptions({ host, user, knownHosts: o.knownHosts });

  const reply = JSON.parse(await fs.readFile(o.reply, 'utf8'));
  if (!isSafeMsgId(reply.msg_id)) throw new Error(`msg_id 非法: ${reply.msg_id}`);
  const check = validateOutbox(reply);
  if (!check.ok) throw new Error(`回复校验失败: ${check.reason}`);

  // 0) 幂等：远端已归档 SENT/ORPHAN 说明这条已经发出或判重，直接跳过。
  // 之前只查本地 done/，上轮超时中断没来得及归档本地时，下一轮会把残留文件
  // 当新消息重推，白白烧掉一整个生成+推送周期，真正的新消息还得排队等。
  if (await alreadyArchivedRemotely(opts, remoteDir, reply.msg_id)) {
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ msg_id: reply.msg_id, skipped: 'already-archived', parts: 0, media: [] }));
    return;
  }

  // 1) 媒体先推到远端 outbox-media/，file 字段改写为远端文件名
  const media = [];
  for (const r of reply.replies) {
    if (!['image', 'video', 'voice', 'file'].includes(r.type)) continue;
    const localPath = path.resolve(r.file);
    await fs.stat(localPath); // 不存在直接抛错，整条回复都不发
    const base = sanitizeFileName(path.basename(localPath));
    await scpTo(opts, localPath, `${remoteDir}/outbox-media/${base}`);
    await fixupRemoteFile(opts, remoteOwner, `${remoteDir}/outbox-media/${base}`);
    r.file = base;
    media.push(base);
  }

  // 2) 回复文件原子落盘：先 scp 到临时名，再 ssh mv 成最终名
  const tmpLocal = path.join(os.tmpdir(), `.${reply.msg_id}.reply-${process.pid}.json`);
  await fs.writeFile(tmpLocal, JSON.stringify(reply, null, 2), 'utf8');
  await fs.chmod(tmpLocal, 0o644).catch(() => {});
  try {
    const tmpRemote = `${remoteDir}/outbox/.${reply.msg_id}.tmp-${process.pid}.json`;
    const finalRemote = `${remoteDir}/outbox/${reply.msg_id}.json`;
    await scpTo(opts, tmpLocal, tmpRemote);
    // 先改属主再改名：一次 ssh 里做完。daemon 每 2 秒扫 outbox，先 mv 再 chown 的话，
    // 中间那 1~2 秒它可能已经把 640 root 的文件认领走，读不到又归档 INVALID。
    // 临时文件是 dot 前缀，daemon 不会认领；mv 在同一文件系统内保留属主与权限，
    // 所以先校验临时文件再 mv，就等于校验了最终文件（之前分 3 次 ssh，
    // 每次往返 2~7 秒，还和 daemon 的认领抢跑报假错）。
    const steps = [];
    const fixup = fixupCommand(remoteOwner, tmpRemote);
    if (fixup) steps.push(fixup);
    const verifyUser = String(remoteOwner ?? '').split(':')[0];
    if (verifyUser) steps.push(`sudo -u ${verifyUser} head -c 1 ${tmpRemote} >/dev/null`);
    steps.push(`mv ${tmpRemote} ${finalRemote}`);
    await sshRun(opts, steps.join(' && '));
  } finally {
    await fs.unlink(tmpLocal).catch(() => {});
  }

  // eslint-disable-next-line no-console
  console.log(JSON.stringify({ msg_id: reply.msg_id, parts: check.expanded.length, media }));
}

main().catch((err) => {
  console.error(`send_reply 失败: ${err?.message ?? err}`);
  process.exit(1);
});
