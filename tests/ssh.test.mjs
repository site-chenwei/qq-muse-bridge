// ssh.test.mjs — Muse 侧 SSH/SCP 命令构造的离线测试（不建立真实连接）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildScpCommand, buildSshCommand, sshCommonArgs, sshTarget, sshOptions } from '../muse_client/lib/ssh.mjs';

const OPTS = { host: '100.120.66.1', user: 'root' };

test('ssh 命令：走 Tailscale 代理隧道、指定密钥与 known_hosts、BatchMode', () => {
  const cmd = buildSshCommand(OPTS, ['ls -1 /tmp']);
  assert.equal(cmd[0], 'ssh');
  assert.ok(cmd.includes('-i'));
  assert.ok(cmd.includes(`${process.env.HOME}/.ssh/id_ed25519`));
  assert.ok(cmd.includes('IdentitiesOnly=yes'));
  assert.ok(cmd.some((a) => a.startsWith('ProxyCommand=python3 /home/hatch/.local/bin/tailscale-proxy-tunnel.py')));
  assert.ok(cmd.some((a) => a === `UserKnownHostsFile=${process.env.HOME}/.ssh/known_hosts_ali`));
  assert.ok(cmd.includes('BatchMode=yes'));
  assert.equal(cmd[cmd.length - 2], 'root@100.120.66.1');
  assert.equal(cmd[cmd.length - 1], 'ls -1 /tmp');
  assert.equal(sshTarget(OPTS), 'root@100.120.66.1');
});

test('known_hosts 按主机自动选：jp 用 known_hosts_jp，显式指定优先', () => {
  const jp = sshOptions({ host: '100.101.58.63', user: 'root' });
  assert.equal(jp.knownHosts, `${process.env.HOME}/.ssh/known_hosts_jp`);
  const ali = sshOptions({ host: '100.120.66.1', user: 'root' });
  assert.equal(ali.knownHosts, `${process.env.HOME}/.ssh/known_hosts_ali`);
  const over = sshOptions({ host: '100.101.58.63', user: 'root', knownHosts: '/tmp/custom_known_hosts' });
  assert.equal(over.knownHosts, '/tmp/custom_known_hosts');
  const jpCmd = buildSshCommand({ host: '100.101.58.63', user: 'root' }, ['true']);
  assert.ok(jpCmd.some((a) => a === `UserKnownHostsFile=${process.env.HOME}/.ssh/known_hosts_jp`));
});

test('scp 命令：与 ssh 共用同一套 -o 参数', () => {
  const cmd = buildScpCommand(OPTS, ['root@100.120.66.1:/x/a.json'], '/tmp/a.json');
  assert.equal(cmd[0], 'scp');
  assert.deepEqual(
    cmd.slice(1, 1 + sshCommonArgs(OPTS).length),
    sshCommonArgs(OPTS),
  );
  assert.equal(cmd[cmd.length - 2], 'root@100.120.66.1:/x/a.json');
  assert.equal(cmd[cmd.length - 1], '/tmp/a.json');
});

test('连接复用：ControlMaster + ControlPersist + keepalive（第一次握手后不再重复）', () => {
  const cmd = buildSshCommand(OPTS, ['true']);
  assert.ok(cmd.includes('ControlMaster=auto'));
  assert.ok(cmd.some((a) => a.startsWith(`ControlPath=${process.env.HOME}/.ssh/cm-`)));
  assert.ok(cmd.includes('ControlPersist=600'));
  assert.ok(cmd.includes('ServerAliveInterval=10'));
  assert.ok(cmd.includes('ServerAliveCountMax=3'));
});
