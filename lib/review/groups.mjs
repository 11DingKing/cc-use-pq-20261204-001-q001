import { boolean, check, code, instant, iso, shape } from '../input.mjs';
import { collect, describe } from '../reducer/latest.mjs';
import { policyAt } from '../registry/captures.mjs';
import { getBinding, parseScope, scopeKey } from '../topology/policy.mjs';

const kinds = ['group', 'switchover', 'switchover-confirm', 'recovery'];

const basisText = {
  primary_silent: '主路未看到新通告',
  primary_withdrawn: '主路明确撤回默认路由',
  primary_noncompliant: '主路仍有通告但现行证据不符合要求',
};

function groupLog(db, group) {
  return db.subjectLog(group, kinds);
}

function registered(db, group) {
  const log = groupLog(db, group);
  check(log.length && log[0].kind === 'group', 'unknown_group', '未登记该终端组');
  return log;
}

function uniqueRequest(log, id) {
  check(!log.some((op) => op.body.raw.id === id), 'operation_exists', '办理编号已使用：' + id);
}

function groupState(events) {
  let state = { phase: 'on-primary', switch: null, recovery: null };
  for (const op of events) {
    if (op.kind === 'switchover') {
      state = op.body.mode === 'immediate'
        ? { phase: 'on-backup', switch: op.body, switchAt: op.at, enteredAt: op.at, recovery: null }
        : { phase: 'switching', switch: op.body, switchAt: op.at, recovery: null };
    } else if (op.kind === 'switchover-confirm') {
      state = { phase: 'on-backup', switch: state.switch, switchAt: state.switchAt, enteredAt: op.at, recovery: null };
    } else if (op.kind === 'recovery') {
      state = { phase: 'on-primary', switch: null, recovery: { at: op.at, evidence: op.body.evidence } };
    }
  }
  return state;
}

function routerRecord(events, routerId, at) {
  const index = new Map();
  for (const event of events) {
    if (event.item.kind !== 'advertisement' || event.assessment.router !== routerId) continue;
    collect(index, routerId, event, {
      seconds: event.item.body.routerSeconds,
      violations: event.assessment.violations,
    });
  }
  const records = index.get(routerId);
  if (!records) return { kind: 'missing', evidence: [] };
  const info = describe(records, at);
  if (info.kind !== 'current') return { kind: info.kind, evidence: info.evidence };
  return { kind: 'current', evidence: info.evidence, captured: info.captured, ...info.value };
}

function primaryBasis(events, routerId, at) {
  const record = routerRecord(events, routerId, at);
  if (record.kind === 'conflict') return { code: 'primary_noncompliant', evidence: record.evidence };
  if (record.kind !== 'current') return { code: 'primary_silent', evidence: record.evidence };
  if (record.seconds === 0) return { code: 'primary_withdrawn', evidence: record.evidence };
  if (record.captured + record.seconds * 1000 <= at) return { code: 'primary_silent', evidence: record.evidence };
  if (record.violations.length) return { code: 'primary_noncompliant', evidence: record.evidence };
  return { code: 'primary_healthy', evidence: record.evidence, captured: record.captured };
}

function usableDefault(events, routerId, at) {
  const record = routerRecord(events, routerId, at);
  const usable = record.kind === 'current' && record.seconds > 0 && record.violations.length === 0 &&
    record.captured + record.seconds * 1000 > at;
  return { usable, evidence: record.evidence };
}

function currentEvidence(db, scope, at) {
  const policy = policyAt(db, at, at);
  getBinding(policy, scope);
  return { policy, events: db.facts(scopeKey(scope), policy.id, at, at) };
}

export function registerGroup(db, raw, at) {
  shape(raw, 'group', ['id', 'scope', 'operator', 'primary', 'backup', 'confirmBackup']);
  code(raw.id, 'group.id');
  code(raw.operator, 'group.operator');
  code(raw.primary, 'group.primary');
  code(raw.backup, 'group.backup');
  boolean(raw.confirmBackup, 'group.confirmBackup');
  const scope = parseScope(raw.scope);
  check(raw.primary !== raw.backup, 'same_router', '主备路由不能登记同一台');
  check(groupLog(db, raw.id).length === 0, 'group_exists', '终端组编号已登记');
  const policy = policyAt(db, at, at);
  const binding = getBinding(policy, scope);
  for (const [label, router] of [['主路', raw.primary], ['备路', raw.backup]]) {
    const found = binding.routers.find(({ id }) => id === router);
    check(found, 'unknown_router', label + '未在网段政策登记：' + router);
    check(found.default, 'router_not_default', label + '未获准提供默认路由：' + router);
  }
  const row = db.append('group', raw.id, at, { raw, policy: policy.id });
  return { sequence: row.seq, id: raw.id, scope, policy: policy.id };
}

export function switchover(db, raw, at) {
  shape(raw, 'switchover', ['id', 'group', 'operator']);
  code(raw.id, 'switchover.id');
  code(raw.group, 'switchover.group');
  code(raw.operator, 'switchover.operator');
  const log = registered(db, raw.group);
  uniqueRequest(log, raw.id);
  const registration = log[0].body.raw;
  const state = groupState(log.slice(1));
  check(state.phase !== 'switching', 'switch_pending', '已有待确认的切换，不能重复办理');
  check(state.phase === 'on-primary', 'already_on_backup', '终端组已在备路，需先办理恢复');
  const { policy, events } = currentEvidence(db, registration.scope, at);
  const basis = primaryBasis(events, registration.primary, at);
  check(basis.code !== 'primary_healthy', 'primary_healthy', '主路现行证据健康，不能办理切换');
  const standby = usableDefault(events, registration.backup, at);
  check(standby.usable, 'backup_unavailable', '备路当前没有合规可用的默认路由通告');
  const mode = registration.confirmBackup ? 'confirm' : 'immediate';
  const body = {
    raw, policy: policy.id, mode,
    basis: { code: basis.code, evidence: basis.evidence },
    backup: { router: registration.backup, evidence: standby.evidence },
  };
  const row = db.append('switchover', raw.group, at, body);
  return {
    sequence: row.seq, id: raw.id, group: raw.group, mode,
    state: mode === 'immediate' ? 'on-backup' : 'switching',
    basis: basis.code, detail: basisText[basis.code], evidence: basis.evidence,
  };
}

export function confirmSwitchover(db, raw, at) {
  shape(raw, 'switchover-confirm', ['id', 'group', 'switch', 'operator']);
  code(raw.id, 'switchover-confirm.id');
  code(raw.group, 'switchover-confirm.group');
  code(raw.switch, 'switchover-confirm.switch');
  code(raw.operator, 'switchover-confirm.operator');
  const log = registered(db, raw.group);
  uniqueRequest(log, raw.id);
  const state = groupState(log.slice(1));
  check(state.phase === 'switching', 'no_pending_switch', '没有待确认的切换');
  check(state.switch.raw.id === raw.switch, 'switch_mismatch', '确认编号与待确认切换不符');
  check(state.switch.raw.operator !== raw.operator, 'separation', '确认人与切换办理人必须不同');
  const row = db.append('switchover-confirm', raw.group, at, { raw });
  return { sequence: row.seq, id: raw.id, group: raw.group, state: 'on-backup', switch: raw.switch };
}

export function recover(db, raw, at) {
  shape(raw, 'recovery', ['id', 'group', 'operator']);
  code(raw.id, 'recovery.id');
  code(raw.group, 'recovery.group');
  code(raw.operator, 'recovery.operator');
  const log = registered(db, raw.group);
  uniqueRequest(log, raw.id);
  const registration = log[0].body.raw;
  const state = groupState(log.slice(1));
  check(state.phase === 'on-backup', 'not_on_backup', '终端组不在备路，无需办理恢复');
  const { policy, events } = currentEvidence(db, registration.scope, at);
  const primary = primaryBasis(events, registration.primary, at);
  check(primary.code === 'primary_healthy', 'primary_not_restored', '主路现行证据未恢复到合规可用');
  check(primary.captured > state.enteredAt, 'recovery_unverified',
    '主路恢复须凭切换生效后采集的新观察，晚到的旧材料不能重新接手');
  const row = db.append('recovery', raw.group, at, { raw, policy: policy.id, evidence: primary.evidence });
  return { sequence: row.seq, id: raw.id, group: raw.group, state: 'on-primary', evidence: primary.evidence };
}

export function groupStatus(db, raw, now) {
  shape(raw, 'group-status', ['id'], ['reference']);
  code(raw.id, 'group-status.id');
  const at = Object.hasOwn(raw, 'reference') ? instant(raw.reference, 'reference') : now;
  check(at <= now, 'future_query', '不能引用未来状态或材料');
  const log = registered(db, raw.id).filter((op) => op.at <= at);
  check(log.length, 'group_not_yet', '终端组在参考时刻尚未登记');
  const registration = log[0].body.raw;
  const state = groupState(log.slice(1));
  const { policy, events } = currentEvidence(db, registration.scope, at);
  const primary = primaryBasis(events, registration.primary, at);
  const standby = usableDefault(events, registration.backup, at);
  const next = [];
  let route;
  if (state.phase === 'on-primary') {
    route = { router: registration.primary, role: 'primary', usable: primary.code === 'primary_healthy' };
    if (!route.usable) {
      next.push(standby.usable
        ? { code: 'file_switchover', key: registration.backup, detail: basisText[primary.code] + '，备路可用，可办理切换' }
        : { code: 'backup_evidence', key: registration.backup, detail: basisText[primary.code] + '，备路也没有合规通告，需先补采备路证据' });
    }
  } else if (state.phase === 'switching') {
    route = { router: registration.primary, role: 'primary', usable: primary.code === 'primary_healthy' };
    next.push({ code: 'confirm_backup', key: state.switch.raw.id, detail: '切换已办理，备路使用待确认' });
  } else {
    route = { router: registration.backup, role: 'backup', usable: standby.usable };
    if (!standby.usable) {
      next.push({ code: 'backup_evidence', key: registration.backup, detail: '备路现行证据不可用，需补采备路通告' });
    }
    next.push(primary.code === 'primary_healthy' && primary.captured > state.enteredAt
      ? { code: 'file_recovery', key: registration.primary, detail: '主路已凭切换后采集的新观察恢复，可办理恢复' }
      : { code: 'primary_refresh', key: registration.primary, detail: '需要主路在切换生效后采集的合规新通告才能办理恢复' });
  }
  return {
    group: raw.id, scope: registration.scope, policy: policy.id, reference: iso(at),
    commitment: { primary: registration.primary, backup: registration.backup, confirmBackup: registration.confirmBackup },
    state: state.phase,
    route,
    switch: state.switch ? {
      id: state.switch.raw.id, basis: state.switch.basis.code, detail: basisText[state.switch.basis.code],
      evidence: state.switch.basis.evidence, mode: state.switch.mode,
      filedAt: iso(state.switchAt), filedBy: state.switch.raw.operator,
      effectiveAt: state.phase === 'switching' ? null : iso(state.enteredAt),
    } : null,
    recovery: state.recovery ? { at: iso(state.recovery.at), evidence: state.recovery.evidence } : null,
    next,
  };
}
