// ssh.mjs — Muse 侧经 Tailscale SSH/SCP 访问前端服务器（现为 jp-ecs）的命令构造与执行。
// 只做传输，不调任何 LLM，不含任何凭据（SSH 走密钥文件）。

import { execFile } from 'node:child_process';

export const DEFAULTS = Object.freeze({
  host: '100.101.58.63', // jp-ecs Tailscale IP（前端现跑在日本服务器上）
  user: 'root',
  key: `${process.env.HOME}/.ssh/id_ed25519`,
  knownHosts: `${process.env.HOME}/.ssh/known_hosts_jp`,
  proxy: 'python3 /home/hatch/.local/bin/tailscale-proxy-tunnel.py',
  remoteDir: '/home/qqfront/qq-muse-bridge',
});

// 主机密钥按 Tailscale IP 分文件存，不能混用：连 ali 用 known_hosts_ali，连 jp 用 known_hosts_jp。
export const KNOWN_HOSTS_BY_HOST = Object.freeze({
  '100.120.66.1': `${process.env.HOME}/.ssh/known_hosts_ali`,
  '100.101.58.63': `${process.env.HOME}/.ssh/known_hosts_jp`,
});

export function sshOptions(o = {}) {
  const host = o.host ?? process.env.QQ_BRIDGE_HOST ?? DEFAULTS.host;
  const user = o.user ?? process.env.QQ_BRIDGE_USER ?? DEFAULTS.user;
  const key = o.key ?? process.env.QQ_BRIDGE_KEY ?? DEFAULTS.key;
  const knownHosts = o.knownHosts ?? process.env.QQ_BRIDGE_KNOWN_HOSTS
    ?? KNOWN_HOSTS_BY_HOST[host] ?? DEFAULTS.knownHosts;
  const proxy = o.proxy ?? process.env.QQ_BRIDGE_PROXY ?? DEFAULTS.proxy;
  return { host, user, key, knownHosts, proxy };
}

/** ssh 的 -o 参数（ssh 与 scp 共用）。 */
export function sshCommonArgs(o = {}) {
  const { key, knownHosts, proxy } = sshOptions(o);
  return [
    '-i', key,
    '-o', 'IdentitiesOnly=yes',
    '-o', `ProxyCommand=${proxy} %h %p`,
    '-o', 'ConnectTimeout=15',
    '-o', 'BatchMode=yes',
    '-o', `UserKnownHostsFile=${knownHosts}`,
    '-o', 'GlobalKnownHostsFile=/dev/null',
  ];
}

export function sshTarget(o = {}) {
  const { host, user } = sshOptions(o);
  return `${user}@${host}`;
}

/** ssh <target> <remote-command...> */
export function buildSshCommand(o = {}, remoteCommand = []) {
  return ['ssh', ...sshCommonArgs(o), sshTarget(o), ...remoteCommand];
}

/** scp <src...> <dst>（src/dst 其中一边是 user@host:path 形式）。 */
export function buildScpCommand(o = {}, sources = [], dest = '') {
  return ['scp', ...sshCommonArgs(o), ...sources, dest];
}

export function run(cmd, args, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err?.code ?? 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), error: err ?? null });
    });
  });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
