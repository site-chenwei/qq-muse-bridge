// fetch_inbox.mjs — Muse 侧从前端服务器拉取 inbox 新消息文件到本地。
// 只做传输，不调模型。用法：
//   node muse_client/fetch_inbox.mjs [--host 100.101.58.63] [--user root]
//       [--remote-dir /home/qqfront/qq-muse-bridge] [--local-dir ./inbox]
//       [--wait <秒>] [--poll-interval <秒，默认 10>]
// 不带 --wait 只拉一次；带 --wait 则轮询到有新消息或超时（轮询本身不调模型）。
// 输出：stdout 一行 JSON {"fetched": [...文件名], "local_dir": "..."}；日志走 stderr。

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { buildScpCommand, buildSshCommand, run, sleep, sshOptions, sshTarget, DEFAULTS } from './lib/ssh.mjs';

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--wait') o.wait = Number(argv[++i]);
    else if (a === '--poll-interval') o.pollInterval = Number(argv[++i]);
    else if (a === '--host') o.host = argv[++i];
    else if (a === '--user') o.user = argv[++i];
    else if (a === '--known-hosts') o.knownHosts = argv[++i];
    else if (a === '--remote-dir') o.remoteDir = argv[++i];
    else if (a === '--local-dir') o.localDir = argv[++i];
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`未知参数: ${a}`);
  }
  return o;
}

const HELP = `fetch_inbox.mjs — 从前端服务器拉取 QQ inbox 新消息
选项：
  --host <ip>            默认 ${DEFAULTS.host}
  --user <user>          默认 ${DEFAULTS.user}
  --known-hosts <path>   默认按 --host 自动选（jp 用 known_hosts_jp，ali 用 known_hosts_ali）
  --remote-dir <path>    远端仓库根目录，默认 ${DEFAULTS.remoteDir}
  --local-dir <path>     本地 inbox 目录，默认 ./inbox
  --wait <秒>            长轮询：有新消息或超时才返回
  --poll-interval <秒>   轮询间隔，默认 10`;

async function listRemoteInbox(o) {
  const remote = `${o.remoteDir}/inbox`;
  const [cmd, ...args] = buildSshCommand(o, [`ls -1 ${remote} 2>/dev/null || true`]);
  const r = await run(cmd, args);
  if (r.code !== 0) throw new Error(`ssh 远端列表失败: ${r.stderr.trim()}`);
  return r.stdout.split('\n').map((s) => s.trim()).filter((n) => n.endsWith('.json') && !n.startsWith('.'));
}

async function fetchOnce(o) {
  const localDir = path.resolve(o.localDir);
  await fs.mkdir(localDir, { recursive: true });
  // 清掉本地已归档的残留：处理完应移到 done/，上轮超时中断时可能没移走，
  // 留着会被下一轮当成新消息重复处理（00:12 就有一次因此白推了一条 ORPHAN）。
  const doneDir = path.join(path.dirname(localDir), 'done');
  const doneNames = await fs.readdir(doneDir).catch(() => []);
  const doneSet = new Set(doneNames);
  for (const name of await fs.readdir(localDir).catch(() => [])) {
    if (doneSet.has(name)) await fs.unlink(path.join(localDir, name)).catch(() => {});
  }
  const remoteNames = await listRemoteInbox(o);
  const fetched = [];
  for (const name of remoteNames) {
    const localPath = path.join(localDir, name);
    try {
      await fs.stat(localPath);
      continue; // 本地已有，跳过
    } catch { /* 不存在，继续下载 */ }
    const src = `${sshTarget(o)}:${o.remoteDir}/inbox/${name}`;
    const [cmd, ...args] = buildScpCommand(o, [src], localPath);
    const r = await run(cmd, args);
    if (r.code !== 0) {
      console.error(`scp ${name} 失败: ${r.stderr.trim()}`);
      continue;
    }
    fetched.push(name);
  }
  return { fetched, localDir };
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    // eslint-disable-next-line no-console
    console.log(HELP);
    process.exit(0);
  }
  const host = o.host ?? process.env.QQ_BRIDGE_HOST ?? DEFAULTS.host;
  const user = o.user ?? process.env.QQ_BRIDGE_USER ?? DEFAULTS.user;
  const remoteDir = o.remoteDir ?? process.env.QQ_BRIDGE_REMOTE_DIR ?? DEFAULTS.remoteDir;
  const localDir = o.localDir ?? process.env.QQ_BRIDGE_LOCAL_DIR ?? './inbox';
  const waitSec = o.wait ?? 0;
  const pollSec = o.pollInterval ?? 10;
  const opts = { ...sshOptions({ host, user, knownHosts: o.knownHosts }), remoteDir, localDir };

  const deadline = Date.now() + waitSec * 1000;
  for (;;) {
    const res = await fetchOnce(opts);
    if (res.fetched.length > 0 || waitSec <= 0 || Date.now() >= deadline) {
      // eslint-disable-next-line no-console
      console.log(JSON.stringify({ fetched: res.fetched, local_dir: res.localDir }));
      process.exit(0);
    }
    await sleep(Math.min(pollSec * 1000, Math.max(0, deadline - Date.now())));
  }
}

main().catch((err) => {
  console.error(`fetch_inbox 失败: ${err?.message ?? err}`);
  process.exit(1);
});
