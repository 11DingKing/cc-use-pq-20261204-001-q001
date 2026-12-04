import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { annex, dualPolicy, heartbeat, main, neighbor, packet, policy, ready, spare, stamp, terminal,
  unknownMAC, uplink } from './lab.mjs';

const directory = mkdtempSync(join(tmpdir(), 'townlink-demo-'));

function cli(file) {
  const invoke = (command, input, reference) => {
    const outcome = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'bin/townlink.mjs',
      '--db', file, '--at', stamp(reference), command], { input: JSON.stringify(input), encoding: 'utf8', timeout: 5000 });
    if (outcome.status !== 0) throw new Error(command + ' ' + (outcome.stderr || outcome.error));
    return JSON.parse(outcome.stdout);
  };
  const fails = (command, input, reference, code) => {
    const outcome = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'bin/townlink.mjs',
      '--db', file, '--at', stamp(reference), command], { input: JSON.stringify(input), encoding: 'utf8', timeout: 5000 });
    assert.equal(outcome.status, 2, command + ' 应以输入错误拒绝');
    assert.equal(JSON.parse(outcome.stderr).error, code);
  };
  return { invoke, fails };
}

try {
  const desk = cli(join(directory, 'verified.sqlite'));
  desk.invoke('initial', policy(), 0);
  desk.invoke('capture', ready('first', 2), 3);
  const initial = desk.invoke('status', { scope: main }, 4);
  assert.equal(initial.state, 'ready');
  desk.invoke('capture', packet('incorrect', [neighbor('unexpected', 5, { mac: unknownMAC })]), 6);
  const alert = desk.invoke('status', { scope: main }, 6);
  assert.equal(alert.state, 'blocked');
  desk.invoke('incident', { id: 'desk-check', owner: 'desk', operator: 'ops', scope: main, code: 'neighbor_blocked',
    key: terminal }, 7);
  desk.invoke('capture', packet('confirmed', [neighbor('renewed', 10)]), 10);
  const resolution = desk.invoke('incident-resolve', { id: 'desk-check', operator: 'desk',
    decision: 'recovered', note: '现场重新核对到登记端口和设备' }, 11);
  assert.deepEqual(resolution.evidence, ['renewed']);
  assert.equal(desk.invoke('status', { scope: annex }, 11).state, 'unobserved');
  const history = desk.invoke('timeline', { scope: main, start: stamp(1), end: stamp(12) }, 12);
  assert.deepEqual(history.periods.map(({ decision }) => decision.state), ['unobserved', 'ready', 'blocked', 'ready']);
  const verified = desk.invoke('verify', {}, 12);
  assert.equal(verified.sequence, 6);

  // 同一网段两个终端组：柜面立即切换，自助终端先确认；晚到旧材料不能接手，新观察确认恢复
  const failover = cli(join(directory, 'failover.sqlite'));
  failover.invoke('initial', dualPolicy(), 0);
  failover.invoke('capture', packet('dual-base', [uplink('m0', 2), spare('s0', 2), neighbor('n0', 2),
    heartbeat('h0', 2)]), 3);
  failover.invoke('group', { id: 'counter-desks', scope: main, operator: 'nets', primary: 'rt-main',
    backup: 'rt-backup', confirmBackup: false }, 4);
  failover.invoke('group', { id: 'kiosk-terminals', scope: main, operator: 'nets', primary: 'rt-main',
    backup: 'rt-backup', confirmBackup: true }, 4);
  failover.invoke('capture', packet('withdraw', [uplink('m1', 10, { routerSeconds: 0, prefixes: [] }),
    spare('s1', 10), heartbeat('h1', 10)]), 11);
  const fast = failover.invoke('switchover', { id: 'sw-counter', group: 'counter-desks', operator: 'nets' }, 12);
  assert.equal(fast.state, 'on-backup');
  assert.equal(fast.basis, 'primary_withdrawn');
  const slow = failover.invoke('switchover', { id: 'sw-kiosk', group: 'kiosk-terminals', operator: 'nets' }, 12);
  assert.equal(slow.state, 'switching');
  failover.invoke('switchover-confirm', { id: 'sw-kiosk-ok', group: 'kiosk-terminals', switch: 'sw-kiosk',
    operator: 'desk' }, 13);
  failover.invoke('capture', packet('late-main', [uplink('m-late', 11)]), 16);
  failover.fails('recovery', { id: 'rc-early', group: 'counter-desks', operator: 'nets' }, 16, 'recovery_unverified');
  const stalled = failover.invoke('group-status', { id: 'counter-desks' }, 16);
  assert.equal(stalled.state, 'on-backup');
  assert.deepEqual(stalled.next.map(({ code }) => code), ['primary_refresh']);
  failover.invoke('capture', packet('main-back', [uplink('m2', 19), heartbeat('h2', 20)]), 20);
  const readyToRecover = failover.invoke('group-status', { id: 'counter-desks' }, 20);
  assert.deepEqual(readyToRecover.next.map(({ code }) => code), ['file_recovery']);
  failover.invoke('recovery', { id: 'rc-counter', group: 'counter-desks', operator: 'nets' }, 21);
  const counterNow = failover.invoke('group-status', { id: 'counter-desks' }, 21);
  const kioskNow = failover.invoke('group-status', { id: 'kiosk-terminals' }, 21);
  assert.equal(counterNow.state, 'on-primary');
  assert.equal(counterNow.route.router, 'rt-main');
  assert.equal(kioskNow.state, 'on-backup');
  assert.equal(kioskNow.route.router, 'rt-backup');
  assert.equal(kioskNow.switch.basis, 'primary_withdrawn');
  const replayed = failover.invoke('verify', {}, 21);
  assert.equal(replayed.sequence, 11);
  console.log(JSON.stringify({ initial: initial.state, detected: alert.state, recovered: resolution.decision,
    historicalStates: history.periods.length, verifiedOperations: verified.sequence,
    groups: { counter: counterNow.route.router, kiosk: kioskNow.route.router },
    failoverOperations: replayed.sequence }));
} finally {
  rmSync(directory, { recursive: true, force: true });
}
