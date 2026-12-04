import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execute } from '../lib/service.mjs';
import { at, dualPolicy, heartbeat, main, neighbor, packet, spare, uplink, unknownMAC } from '../examples/lab.mjs';

function setup(t, revision = dualPolicy()) {
  const dir = mkdtempSync(join(tmpdir(), 'townlink-groups-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'work.sqlite');
  const run = (action, body, seconds) => execute(path, action, body, at(seconds));
  run('initial', revision, 0);
  return run;
}

const counter = { id: 'counter-desks', scope: main, operator: 'nets', primary: 'rt-main',
  backup: 'rt-backup', confirmBackup: false };
const kiosk = { ...counter, id: 'kiosk-terminals', confirmBackup: true };

function healthy(run, tag, second) {
  run('capture', packet('base-' + tag, [
    uplink('main-' + tag, second),
    spare('spare-' + tag, second),
    neighbor('term-' + tag, second),
    heartbeat('beat-' + tag, second),
  ]), second + 1);
}

function withdrawn(run, tag, second) {
  run('capture', packet('down-' + tag, [
    uplink('main-zero-' + tag, second, { routerSeconds: 0, prefixes: [] }),
    spare('spare-refresh-' + tag, second),
    heartbeat('beat-down-' + tag, second),
  ]), second + 1);
}

test('group registration checks scope, routers and duplicates', (t) => {
  const run = setup(t);
  assert.throws(() => run('group', { ...counter, scope: { site: 'town-east', segment: 'hall' } }, 1),
    { code: 'unknown_scope' });
  assert.throws(() => run('group', { ...counter, primary: 'rt-ghost' }, 1), { code: 'unknown_router' });
  assert.throws(() => run('group', { ...counter, backup: 'rt-ghost' }, 1), { code: 'unknown_router' });
  assert.throws(() => run('group', { ...counter, backup: 'rt-main' }, 1), { code: 'same_router' });
  const registered = run('group', counter, 1);
  assert.equal(registered.policy, 'dual');
  assert.throws(() => run('group', counter, 2), { code: 'group_exists' });
  run('group', kiosk, 2);
  const status = run('group-status', { id: 'counter-desks' }, 3);
  assert.equal(status.state, 'on-primary');
  assert.equal(status.route.router, 'rt-main');
  assert.equal(status.route.usable, false);
  assert.deepEqual(status.next.map(({ code }) => code), ['backup_evidence']);
  assert.throws(() => run('group-status', { id: 'ghost' }, 3), { code: 'unknown_group' });
});

test('registration requires both routers to be permitted default providers', (t) => {
  const restricted = dualPolicy('restricted');
  restricted.sites[0].segments[0].routers[1].default = false;
  const run = setup(t, restricted);
  assert.throws(() => run('group', counter, 1), { code: 'router_not_default' });
});

test('switchover basis distinguishes silent, withdrawn and noncompliant primary', (t) => {
  const run = setup(t);
  run('group', counter, 1);
  healthy(run, 'one', 2);
  assert.throws(() => run('switchover', { id: 'sw-early', group: 'counter-desks', operator: 'nets' }, 5),
    { code: 'primary_healthy' });
  run('capture', packet('bad-main', [uplink('main-bad', 10, { mac: unknownMAC })]), 11);
  const noncompliant = run('switchover', { id: 'sw-bad', group: 'counter-desks', operator: 'nets' }, 12);
  assert.equal(noncompliant.basis, 'primary_noncompliant');
  assert.equal(noncompliant.state, 'on-backup');
  assert.deepEqual(noncompliant.evidence, ['main-bad']);
  run('capture', packet('main-good', [uplink('main-fixed', 20), heartbeat('beat-fix', 20)]), 21);
  run('recovery', { id: 'rc-1', group: 'counter-desks', operator: 'nets' }, 22);
  withdrawn(run, 'two', 30);
  const pulled = run('switchover', { id: 'sw-2', group: 'counter-desks', operator: 'nets' }, 32);
  assert.equal(pulled.basis, 'primary_withdrawn');
  run('capture', packet('main-back', [uplink('main-new', 40), heartbeat('beat-new', 40)]), 41);
  run('recovery', { id: 'rc-2', group: 'counter-desks', operator: 'nets' }, 42);
  run('capture', packet('spare-only', [spare('spare-long', 50), heartbeat('beat-50', 50)]), 51);
  const silent = run('switchover', { id: 'sw-3', group: 'counter-desks', operator: 'nets' }, 105);
  assert.equal(silent.basis, 'primary_silent');
  assert.deepEqual(silent.evidence, ['main-new']);
  run('capture', packet('main-recent', [uplink('main-recent', 108), heartbeat('beat-108', 108)]), 109);
  run('recovery', { id: 'rc-3', group: 'counter-desks', operator: 'nets' }, 110);
  assert.equal(run('group-status', { id: 'counter-desks' }, 110).state, 'on-primary');
  assert.equal(run('verify', {}, 110).sequence, 15);
});

test('confirm-required group waits for a second operator before using backup', (t) => {
  const run = setup(t);
  run('group', kiosk, 1);
  healthy(run, 'one', 2);
  withdrawn(run, 'two', 10);
  const filed = run('switchover', { id: 'sw-k', group: 'kiosk-terminals', operator: 'nets' }, 12);
  assert.equal(filed.state, 'switching');
  assert.equal(filed.mode, 'confirm');
  assert.throws(() => run('switchover', { id: 'sw-again', group: 'kiosk-terminals', operator: 'nets' }, 12),
    { code: 'switch_pending' });
  const pending = run('group-status', { id: 'kiosk-terminals' }, 12);
  assert.equal(pending.state, 'switching');
  assert.equal(pending.route.router, 'rt-main');
  assert.equal(pending.route.usable, false);
  assert.equal(pending.switch.effectiveAt, null);
  assert.deepEqual(pending.next.map(({ code }) => code), ['confirm_backup']);
  assert.throws(() => run('switchover-confirm', { id: 'cf-1', group: 'kiosk-terminals', switch: 'sw-k',
    operator: 'nets' }, 13), { code: 'separation' });
  assert.throws(() => run('switchover-confirm', { id: 'cf-1', group: 'kiosk-terminals', switch: 'sw-other',
    operator: 'desk' }, 13), { code: 'switch_mismatch' });
  const confirmed = run('switchover-confirm', { id: 'cf-1', group: 'kiosk-terminals', switch: 'sw-k',
    operator: 'desk' }, 13);
  assert.equal(confirmed.state, 'on-backup');
  assert.throws(() => run('switchover-confirm', { id: 'cf-2', group: 'kiosk-terminals', switch: 'sw-k',
    operator: 'desk' }, 14), { code: 'no_pending_switch' });
  const onBackup = run('group-status', { id: 'kiosk-terminals' }, 14);
  assert.equal(onBackup.state, 'on-backup');
  assert.equal(onBackup.route.router, 'rt-backup');
  assert.equal(onBackup.route.usable, true);
  assert.equal(onBackup.switch.basis, 'primary_withdrawn');
  assert.equal(onBackup.switch.filedBy, 'nets');
  assert.equal(onBackup.switch.mode, 'confirm');
});

test('late primary material cannot retake a confirmed group and groups recover independently', (t) => {
  const run = setup(t);
  run('group', counter, 1);
  run('group', kiosk, 1);
  healthy(run, 'one', 2);
  withdrawn(run, 'two', 10);
  run('switchover', { id: 'sw-c', group: 'counter-desks', operator: 'nets' }, 12);
  run('switchover', { id: 'sw-k', group: 'kiosk-terminals', operator: 'nets' }, 12);
  run('switchover-confirm', { id: 'cf-k', group: 'kiosk-terminals', switch: 'sw-k', operator: 'desk' }, 13);
  run('capture', packet('late-main', [uplink('main-late', 11)]), 16);
  assert.throws(() => run('recovery', { id: 'rc-early', group: 'counter-desks', operator: 'nets' }, 16),
    { code: 'recovery_unverified' });
  const stalled = run('group-status', { id: 'counter-desks' }, 16);
  assert.equal(stalled.state, 'on-backup');
  assert.deepEqual(stalled.next.map(({ code }) => code), ['primary_refresh']);
  run('capture', packet('fresh-main', [uplink('main-fresh', 19), heartbeat('beat-19', 19)]), 20);
  const ready = run('group-status', { id: 'counter-desks' }, 20);
  assert.deepEqual(ready.next.map(({ code }) => code), ['file_recovery']);
  const recovered = run('recovery', { id: 'rc-c', group: 'counter-desks', operator: 'nets' }, 21);
  assert.deepEqual(recovered.evidence, ['main-fresh']);
  const counterNow = run('group-status', { id: 'counter-desks' }, 21);
  const kioskNow = run('group-status', { id: 'kiosk-terminals' }, 21);
  assert.equal(counterNow.state, 'on-primary');
  assert.equal(counterNow.route.router, 'rt-main');
  assert.equal(counterNow.route.usable, true);
  assert.deepEqual(counterNow.recovery.evidence, ['main-fresh']);
  assert.equal(kioskNow.state, 'on-backup');
  assert.equal(kioskNow.route.router, 'rt-backup');
  assert.equal(kioskNow.switch.basis, 'primary_withdrawn');
  assert.deepEqual(kioskNow.next.map(({ code }) => code), ['file_recovery']);
  const kioskRecovered = run('recovery', { id: 'rc-k', group: 'kiosk-terminals', operator: 'nets' }, 22);
  assert.equal(kioskRecovered.state, 'on-primary');
  assert.equal(run('verify', {}, 22).sequence, 12);
});

test('switchover requires compliant backup evidence at filing time', (t) => {
  const run = setup(t);
  run('group', counter, 1);
  run('capture', packet('main-only', [uplink('main-solo', 2), heartbeat('beat-solo', 2)]), 3);
  run('capture', packet('main-down', [uplink('main-zero', 10, { routerSeconds: 0, prefixes: [] })]), 11);
  assert.throws(() => run('switchover', { id: 'sw-no-backup', group: 'counter-desks', operator: 'nets' }, 12),
    { code: 'backup_unavailable' });
  const stuck = run('group-status', { id: 'counter-desks' }, 12);
  assert.equal(stuck.state, 'on-primary');
  assert.deepEqual(stuck.next.map(({ code }) => code), ['backup_evidence']);
});

test('operation ids are unique per group and state transitions are guarded', (t) => {
  const run = setup(t);
  run('group', counter, 1);
  healthy(run, 'one', 2);
  withdrawn(run, 'two', 10);
  assert.throws(() => run('switchover', { id: 'sw-x', group: 'ghost', operator: 'nets' }, 12),
    { code: 'unknown_group' });
  assert.throws(() => run('recovery', { id: 'rc-x', group: 'counter-desks', operator: 'nets' }, 12),
    { code: 'not_on_backup' });
  run('switchover', { id: 'sw-x', group: 'counter-desks', operator: 'nets' }, 12);
  assert.throws(() => run('switchover', { id: 'sw-x', group: 'counter-desks', operator: 'nets' }, 13),
    { code: 'operation_exists' });
  assert.throws(() => run('switchover', { id: 'sw-y', group: 'counter-desks', operator: 'nets' }, 13),
    { code: 'already_on_backup' });
});

test('group operations appear in audit and replay cleanly', (t) => {
  const run = setup(t);
  run('group', counter, 1);
  healthy(run, 'one', 2);
  withdrawn(run, 'two', 10);
  run('switchover', { id: 'sw-c', group: 'counter-desks', operator: 'nets' }, 12);
  const kinds = run('audit', { limit: 20 }, 12).results.map(({ kind }) => kind);
  assert.deepEqual(kinds, ['initial', 'group', 'capture', 'capture', 'switchover']);
  const summary = run('audit', { kind: 'switchover' }, 12).results[0];
  assert.equal(summary.outcome.group, 'counter-desks');
  assert.equal(summary.outcome.basis, 'primary_withdrawn');
  assert.equal(summary.outcome.mode, 'immediate');
  assert.equal(run('verify', {}, 12).sequence, 5);
});
