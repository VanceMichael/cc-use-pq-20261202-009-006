import { actor, award, event, notify, pool, rule, version } from './model.js';
import type { Desk } from './model.js';
import { checksum, id, integer, restrict } from './input.js';
import type { Inputs } from './input.js';
import { coverageAt } from './rights.js';
import { fingerprint } from './digest.js';
import { awardForWork, poolDemand } from './pools.js';

export function offer(state: Desk, by: string, data: Inputs) {
  actor(state, by, 'editor');
  restrict(data, ['id', 'decision', 'work', 'version', 'storage', 'checksum', 'pool'], 'offer');
  const decision = award(state, id(data.decision, 'decision'));
  const work = version(state, id(data.work, 'work'), integer(data.version, 'version', 1, 1000));
  const isSelected = decision.rows.some(row => row.work === work.id && row.version === work.version &&
    row.result === 'selected');
  let poolName: string | undefined;
  let demandOverride;
  if (data.pool !== undefined) {
    const target = pool(state, id(data.pool, 'pool'));
    rule(target.categories.includes(work.category), 'pool-category', '该奖池不适用此体裁稿件', 409);
    rule(awardForWork(state, work.id, target.id), 'award-not-finalized',
      '该稿件未在此奖池最终获奖，不能按该奖池规则办理', 409);
    poolName = target.id;
    demandOverride = poolDemand(state, target.id);
  }
  // 普通入藏仅限体裁入选；带奖池入藏凭最终确认的专题奖占位办理。
  rule(isSelected || poolName !== undefined,
    'not-selected', '只有锁定决议中的入选版本或最终获奖作品可发起馆藏', 409);
  const storage = actor(state, id(data.storage, 'storage'), 'library').id;
  const idValue = id(data.id, 'id');
  rule(!state.deposits.some(row => row.id === idValue ||
    (row.decision === decision.id && row.work === work.id && row.storage === storage &&
      (row.status === 'offered' || row.status === 'accepted'))),
    'duplicate-offer', '已存在进行中的馆藏办理', 409);
  const rights = coverageAt(state, work.id, work.version, state.now, false, demandOverride);
  rule(rights.complete, 'insufficient-rights', '当前稿件未获所有作者完整授权', 409);
  const row = {
    id: idValue, work: work.id, version: work.version, storage, decision: decision.id,
    status: 'offered' as const, offeredAt: state.now, changedAt: state.now,
    checksum: checksum(data.checksum, 'checksum'), grantIds: rights.grantIds,
    ...(poolName ? { pool: poolName } : {}),
  };
  state.deposits.push(row);
  notify(state, storage, 'deposit-offered', idValue);
  event(state, by, 'deposit-offered', { id: idValue, storage, grantIds: rights.grantIds,
    ...(poolName ? { pool: poolName } : {}) }, work.id);
  return row;
}

export function accept(state: Desk, by: string, data: Inputs) {
  actor(state, by, 'library');
  restrict(data, ['id', 'checksum'], 'accept');
  const key = id(data.id, 'id');
  const row = state.deposits.find(item => item.id === key && item.storage === by);
  rule(row, 'missing-deposit', '没有为本馆办理的入藏邀约', 404);
  rule(row.status === 'offered', 'deposit-closed', '入藏邀约当前不可签收', 409);
  rule(row.checksum === checksum(data.checksum, 'checksum'),
    'checksum-mismatch', '馆藏文件与邀约中的摘要不一致', 409);
  const rights = coverageAt(state, row.work, row.version, state.now, false,
    row.pool ? poolDemand(state, row.pool) : undefined);
  rule(rights.complete, 'insufficient-rights', '复核时授权已变化', 409);
  row.status = 'accepted';
  row.acceptedAt = state.now;
  row.changedAt = state.now;
  row.grantIds = rights.grantIds;
  const body = { deposit: row.id, work: row.work, version: row.version, checksum: row.checksum,
    decision: row.decision, grantIds: row.grantIds, acceptedAt: row.acceptedAt, storage: row.storage };
  const receipt = { ...body, digest: fingerprint(body) };
  event(state, by, 'deposit-accepted', receipt, row.work);
  for (const author of version(state, row.work, row.version).authors) notify(state, author, 'deposit-accepted', row.id);
  return receipt;
}
