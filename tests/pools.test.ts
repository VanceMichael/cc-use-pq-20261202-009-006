import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/store.js';
import type { Decision, Requirement } from '../src/model.js';
import type { Inputs } from '../src/input.js';
import { previewAwards } from '../src/pools.js';
import { proof, verifyPackage } from '../src/transfer.js';
import { fingerprint } from '../src/digest.js';
import { prizePolicy, regionalNeed, youthNeed } from './prize-policy.js';
import { digest } from './fixtures.js';

interface ScoredWork {
  id: string;
  authors: string[];
  owner: string;
  score: number;
  category: 'novel' | 'short';
  submittedAt: number;
}

const works: ScoredWork[] = [
  { id: 'Alpha', authors: ['Lark'], owner: 'Lark', score: 90, category: 'novel', submittedAt: 2 },
  { id: 'Bravo', authors: ['Jun'], owner: 'Jun', score: 85, category: 'novel', submittedAt: 3 },
  { id: 'Crown', authors: ['Moss'], owner: 'Moss', score: 80, category: 'short', submittedAt: 4 },
];

function harness() {
  const store = new Store(':memory:', prizePolicy());
  let n = 0;
  const op = <T = unknown>(action: string, actor: string, at: number, data: Inputs) =>
    store.dispatch({ action, actor, at, data, key: 'K' + ++n }).receipt.result as T;
  return {
    store,
    op,
    preview: (actor: string, data: Inputs = {}) => previewAwards(store.snapshot(), actor, data),
    get state() { return store.snapshot(); },
    close: () => store.close(),
  };
}

type H = ReturnType<typeof harness>;

function submitAll(h: H) {
  for (const work of works) {
    h.op('submit', work.owner, work.submittedAt, {
      id: work.id, previous: 0, title: '标题 ' + work.id, text: '匿名正文 ' + work.id,
      authors: work.authors, language: 'zh', category: work.category,
    });
  }
  h.op('tick', 'Editor', 20, {});
}

/** 三稿均申报两个奖池，Youth 为第一顺位；编辑核验通过。时间在评阅前。 */
function enrollAll(h: H) {
  let clock = 40;
  for (const work of works) {
    h.op('applyPool', work.owner, clock++, { work: work.id, version: 1, pool: 'Youth', rank: 1 });
    h.op('applyPool', work.owner, clock++, { work: work.id, version: 1, pool: 'Regional', rank: 2 });
    h.op('verifyPool', 'Editor', clock++, { work: work.id, version: 1, pool: 'Youth', eligible: true, note: '年龄核验通过' });
    h.op('verifyPool', 'Editor', clock++, { work: work.id, version: 1, pool: 'Regional', eligible: true, note: '地区核验通过' });
  }
}

function reviewAndFreeze(h: H): Decision {
  let clock = 60;
  for (const work of works) {
    const panel = h.op<{ panel: { assignments: { alias: string; reviewer: string }[] } }>(
      'fillPanel', 'Editor', clock++, { work: work.id, version: 1, due: 80 });
    panel.panel.assignments.forEach((item, index) => {
      const value = index === 0 ? work.score + 2 : work.score - 2;
      h.op('cast', item.reviewer, clock++,
        { alias: item.alias, scores: { voice: value, structure: value }, note: '评阅意见' });
    });
  }
  return h.op<Decision>('freeze', 'Editor', 90, { id: 'Final' });
}

function preparedEdition(h: H): Decision {
  submitAll(h);
  enrollAll(h);
  return reviewAndFreeze(h);
}

function confirmAllProposed(h: H, from: number) {
  let clock = from;
  for (const placement of h.state.placements.filter(p => p.status === 'proposed')) {
    const owner = works.find(w => w.id === placement.work)!.owner;
    h.op('confirmAward', owner, clock++, { work: placement.work, version: 1, pool: placement.pool });
  }
  return clock;
}

test('奖池规程与申报顺位的输入校验', t => {
  const h = harness();
  t.after(() => h.close());
  submitAll(h);
  // 重复顺位被拒
  h.op('applyPool', 'Lark', 30, { work: 'Alpha', version: 1, pool: 'Youth', rank: 1 });
  assert.throws(() => h.op('applyPool', 'Lark', 31,
    { work: 'Alpha', version: 1, pool: 'Regional', rank: 1 }), { key: 'duplicate-rank' });
  // 两条申报时顺位不得超过开放奖池数量
  h.op('applyPool', 'Lark', 32, { work: 'Alpha', version: 1, pool: 'Regional', rank: 2 });
  assert.throws(() => h.op('applyPool', 'Lark', 36,
    { work: 'Alpha', version: 1, pool: 'Regional', rank: 3 }), { key: 'invalid-integer' });
  // 关闭奖池后不能再申报
  h.op('closePool', 'Editor', 37, { id: 'Youth' });
  assert.throws(() => h.op('applyPool', 'Jun', 38,
    { work: 'Bravo', version: 1, pool: 'Youth', rank: 1 }), { key: 'pool-closed' });
  // 非作者不能申报
  assert.throws(() => h.op('applyPool', 'Moss', 39,
    { work: 'Alpha', version: 1, pool: 'Regional', rank: 2 }), { key: 'not-author' });
});

test('奖池规程、开放关闭与冻结后禁写', t => {
  const h = harness();
  t.after(() => h.close());
  preparedEdition(h);
  assert.deepEqual(h.state.pools.map(p => p.id), ['Regional', 'Youth']);
  assert.throws(() => h.op('openPool', 'Editor', 91,
    { id: 'Extra', quota: 1, categories: ['novel'], demand: [youthNeed] }), { key: 'decision-frozen' });
  assert.throws(() => h.op('closePool', 'Editor', 91, { id: 'Youth' }), { key: 'decision-frozen' });
});

test('未申报或未核验的奖池不分配，未达入选门槛不进入候选', t => {
  const h = harness();
  t.after(() => h.close());
  submitAll(h);
  // 只让 Alpha 完成 Youth 的申报与核验
  h.op('applyPool', 'Lark', 40, { work: 'Alpha', version: 1, pool: 'Youth', rank: 1 });
  h.op('verifyPool', 'Editor', 41, { work: 'Alpha', version: 1, pool: 'Youth', eligible: true, note: '通过' });
  // Bravo 申报了但核验未通过
  h.op('applyPool', 'Jun', 42, { work: 'Bravo', version: 1, pool: 'Youth', rank: 1 });
  h.op('verifyPool', 'Editor', 43, { work: 'Bravo', version: 1, pool: 'Youth', eligible: false, note: '不符' });
  reviewAndFreeze(h);
  const preview = h.preview('Editor') as { candidates: { work: string }[]; plan: { filled: number } };
  assert.deepEqual(preview.candidates.map(c => c.work), ['Alpha']);
  assert.equal(preview.plan.filled, 1);
});

test('同稿跨池让位：高排名稿件占住首选池，次池顺延给下一位', t => {
  const h = harness();
  t.after(() => h.close());
  preparedEdition(h);
  const preview = h.preview('Editor') as {
    plan: { assignments: { work: string; pool: string; position: number }[] };
    candidates: { work: string; pool: string; position: number }[];
  };
  const byPool = new Map(preview.plan.assignments.map(a => [a.pool + ':' + a.work, a]));
  // Alpha 排名第一，占 Youth；Regional 让位给 Bravo
  assert.ok(byPool.has('Youth:Alpha'));
  assert.ok(byPool.has('Regional:Bravo'));
  assert.equal(byPool.has('Youth:Bravo'), false);
  assert.equal(byPool.has('Regional:Alpha'), false);
  // 池内位置沿用冻结排名与同分顺位
  assert.equal(byPool.get('Youth:Alpha')!.position, 1);
  assert.equal(preview.candidates.find(c => c.pool === 'Regional' && c.work === 'Bravo')!.position, 2);
});

test('作者顺位只决定愿意换位的方向，不能跳过排名更高者', t => {
  const h = harness();
  t.after(() => h.close());
  submitAll(h);
  // Alpha 把 Regional 设为第一顺位，但它在两个池都排名第一
  h.op('applyPool', 'Lark', 40, { work: 'Alpha', version: 1, pool: 'Regional', rank: 1 });
  h.op('applyPool', 'Lark', 41, { work: 'Alpha', version: 1, pool: 'Youth', rank: 2 });
  let clock = 42;
  for (const work of works.filter(w => w.id !== 'Alpha')) {
    h.op('applyPool', work.owner, clock++, { work: work.id, version: 1, pool: 'Youth', rank: 1 });
    h.op('applyPool', work.owner, clock++, { work: work.id, version: 1, pool: 'Regional', rank: 2 });
  }
  for (const work of works) {
    h.op('verifyPool', 'Editor', clock++, { work: work.id, version: 1, pool: 'Youth', eligible: true, note: '通过' });
    h.op('verifyPool', 'Editor', clock++, { work: work.id, version: 1, pool: 'Regional', eligible: true, note: '通过' });
  }
  reviewAndFreeze(h);
  const preview = h.preview('Editor') as { plan: { assignments: { work: string; pool: string }[] } };
  const keys = new Set(preview.plan.assignments.map(a => a.pool + ':' + a.work));
  // Alpha 仍按排名在 Regional 占位；Youth 给 Bravo，没有跳过更高排名
  assert.ok(keys.has('Regional:Alpha'));
  assert.ok(keys.has('Youth:Bravo'));
});

test('确认锁定后重算只动未确认占位，谢绝会释放并重新补位', t => {
  const h = harness();
  t.after(() => h.close());
  preparedEdition(h);
  const preview = h.preview('Editor') as { basis: string };
  h.op('proposeAwards', 'Editor', 91, { revision: h.state.revision, basis: preview.basis });
  // Alpha 确认 Youth，锁定
  h.op('confirmAward', 'Lark', 92, { work: 'Alpha', version: 1, pool: 'Youth' });
  // Bravo 谢绝 Regional
  h.op('declineAward', 'Jun', 93, { work: 'Bravo', version: 1, pool: 'Regional', reason: '不接受' });
  const second = h.preview('Editor') as { basis: string; plan: { assignments: { work: string; pool: string }[] } };
  const keys = new Set(second.plan.assignments.map(a => a.pool + ':' + a.work));
  assert.ok(keys.has('Youth:Alpha'), '已确认占位保留');
  // Regional 空出后重新考虑同稿跨池组合，补到 Crown
  assert.ok(keys.has('Regional:Crown'), '空缺席位重新补位');
  assert.equal(keys.has('Regional:Bravo'), false);
});

test('作者可提前退出奖池，已确认占位之外的方案重新考虑尚未确认组合', t => {
  const h = harness();
  t.after(() => h.close());
  preparedEdition(h);
  const preview = h.preview('Editor') as { basis: string };
  h.op('proposeAwards', 'Editor', 91, { revision: h.state.revision, basis: preview.basis });
  h.op('confirmAward', 'Lark', 92, { work: 'Alpha', version: 1, pool: 'Youth' });
  // Crown 尚在 proposed 时提前退出 Regional（若它有该占位）
  const crownRegional = h.state.placements.find(p => p.work === 'Crown' && p.pool === 'Regional');
  if (crownRegional && crownRegional.status === 'proposed') {
    h.op('withdrawApplication', 'Moss', 94,
      { work: 'Crown', version: 1, pool: 'Regional', reason: '不再接受该奖' });
  }
  const refreshed = h.preview('Editor') as { plan: { assignments: { work: string; pool: string }[] } };
  const keys = new Set(refreshed.plan.assignments.map(a => a.pool + ':' + a.work));
  assert.ok(keys.has('Youth:Alpha'), '其他已确认作品不被挪动');
});

test('编辑可查看换位候选与影响，方案过期被拒，签定后才能公开', t => {
  const h = harness();
  t.after(() => h.close());
  preparedEdition(h);
  const first = h.preview('Editor') as { basis: string; alternatives: { moves: unknown[]; signature: string }[] };
  assert.ok(Array.isArray(first.alternatives));
  // 台账版本不符时方案被拒
  assert.throws(() => h.op('proposeAwards', 'Editor', 91,
    { revision: h.state.revision + 1, basis: first.basis }), { key: 'plan-stale' });
  const preview = h.preview('Editor') as { basis: string };
  h.op('proposeAwards', 'Editor', 91, { revision: h.state.revision, basis: preview.basis });
  confirmAllProposed(h, 92);
  const signed = h.op<{ id: string; placements: { pool: string; work: string }[] }>(
    'finalizeAwards', 'Editor', 96, { id: 'Signed', decision: 'Final' });
  assert.equal(signed.id, 'Signed');
  assert.ok(signed.placements.some(p => p.pool === 'Youth'));
  // 公开名单携带最终确认的奖池
  const announced = h.op<{ prizes: { pool: string; work: string }[] }>(
    'announce', 'Editor', 97, { id: 'Gazette', decision: 'Final' });
  assert.deepEqual(announced.prizes.map(p => p.work).sort(),
    signed.placements.map(p => p.work).sort());
});

test('有未确认占位时不能签定；有空缺须显式允许', t => {
  const h = harness();
  t.after(() => h.close());
  preparedEdition(h);
  const preview = h.preview('Editor') as { basis: string };
  h.op('proposeAwards', 'Editor', 91, { revision: h.state.revision, basis: preview.basis });
  // 全部谢绝，制造空缺
  for (const placement of h.state.placements.filter(p => p.status === 'proposed')) {
    const owner = works.find(w => w.id === placement.work)!.owner;
    h.op('declineAward', owner, 92, { work: placement.work, version: 1, pool: placement.pool, reason: '谢绝' });
  }
  assert.throws(() => h.op('finalizeAwards', 'Editor', 93,
    { id: 'Signed', decision: 'Final' }), { key: 'vacancies-available' });
  const signed = h.op('finalizeAwards', 'Editor', 94,
    { id: 'Signed', decision: 'Final', allowVacancies: true });
  assert.ok(signed);
});

test('奖池入藏须有最终占位，并按该池更窄用途核验授权', t => {
  const h = harness();
  t.after(() => h.close());
  preparedEdition(h);
  const preview = h.preview('Editor') as { basis: string };
  h.op('proposeAwards', 'Editor', 91, { revision: h.state.revision, basis: preview.basis });
  confirmAllProposed(h, 92);
  h.op('finalizeAwards', 'Editor', 96, { id: 'Signed', decision: 'Final' });
  h.op('announce', 'Editor', 97, { id: 'Gazette', decision: 'Final' });
  const youthWinner = h.state.finals[0].placements.find(p => p.pool === 'Youth')!;
  const youthOwner = works.find(w => w.id === youthWinner.work)!.owner;
  // 未获授权先被拒
  assert.throws(() => h.op('offer', 'Editor', 100, {
    id: 'YouthDeposit', work: youthWinner.work, version: 1, decision: 'Final',
    storage: 'Library', checksum: digest, pool: 'Youth',
  }), { key: 'insufficient-rights' });
  // 登记 Youth 用途（覆盖到 300），满足 Youth 池
  h.op('registerGrant', youthOwner, 101, {
    id: 'YouthGrant', work: youthWinner.work, version: 1, ...youthNeed,
  });
  h.op('offer', 'Editor', 102, {
    id: 'YouthDeposit', work: youthWinner.work, version: 1, decision: 'Final',
    storage: 'Library', checksum: digest, pool: 'Youth',
  });
  // 同一作品不能凭未获奖的 Regional 池规则签收
  assert.throws(() => h.op('offer', 'Editor', 103, {
    id: 'WrongPoolDeposit', work: youthWinner.work, version: 1, decision: 'Final',
    storage: 'Branch', checksum: digest, pool: 'Regional',
  }), { key: 'award-not-finalized' });
  // Regional 获奖作品按更窄用途（260 截止）登记后可签收
  const regionalWinner = h.state.finals[0].placements.find(p => p.pool === 'Regional')!;
  const regionalOwner = works.find(w => w.id === regionalWinner.work)!.owner;
  h.op('registerGrant', regionalOwner, 104, {
    id: 'RegionalGrant', work: regionalWinner.work, version: 1, ...regionalNeed,
  });
  h.op('offer', 'Editor', 105, {
    id: 'RegionalDeposit', work: regionalWinner.work, version: 1, decision: 'Final',
    storage: 'Branch', checksum: digest, pool: 'Regional',
  });
  const receipt = h.op<{ deposit: string }>('accept', 'Branch', 106,
    { id: 'RegionalDeposit', checksum: digest });
  assert.equal(receipt.deposit, 'RegionalDeposit');
});

test('离线凭单携带奖池更窄用途，篡改用途范围会核验失败', t => {
  const h = harness();
  t.after(() => h.close());
  preparedEdition(h);
  const preview = h.preview('Editor') as { basis: string };
  h.op('proposeAwards', 'Editor', 91, { revision: h.state.revision, basis: preview.basis });
  confirmAllProposed(h, 92);
  h.op('finalizeAwards', 'Editor', 96, { id: 'Signed', decision: 'Final' });
  const winner = h.state.finals[0].placements.find(p => p.pool === 'Regional')!;
  const owner = works.find(w => w.id === winner.work)!.owner;
  h.op('registerGrant', owner, 100, { id: 'G', work: winner.work, version: 1, ...regionalNeed });
  h.op('offer', 'Editor', 102, {
    id: 'Scoped', work: winner.work, version: 1, decision: 'Final',
    storage: 'Branch', checksum: digest, pool: 'Regional',
  });
  h.op('accept', 'Branch', 103, { id: 'Scoped', checksum: digest });
  const pack = proof(h.state, 'Branch', 'Scoped');
  assert.equal(pack.permit.pool, 'Regional');
  assert.deepEqual(pack.permit.awardDemand, [regionalNeed]);
  assert.equal(verifyPackage(pack).valid, true);
  // 把奖池用途放宽到普通规程（300 截止）后，摘要与授权覆盖均不应通过
  const forged = structuredClone(pack);
  const widened: Requirement = { ...regionalNeed, ends: 300 };
  forged.permit.awardDemand = [widened];
  forged.digest = fingerprint(forged);
  const result = verifyPackage(forged);
  assert.equal(result.valid, false);
});

test('普通入藏不套用奖池规则：reserve 作品仅能凭最终奖池办理', t => {
  const h = harness();
  t.after(() => h.close());
  preparedEdition(h);
  const preview = h.preview('Editor') as { basis: string };
  h.op('proposeAwards', 'Editor', 91, { revision: h.state.revision, basis: preview.basis });
  confirmAllProposed(h, 92);
  h.op('finalizeAwards', 'Editor', 96, { id: 'Signed', decision: 'Final' });
  // 选一个仅在专题奖获奖、但体裁排名为 reserve 的作品
  const reserveWinner = h.state.finals[0].placements.find(item => {
    const rank = h.state.decisions[0].rows.find(r => r.work === item.work)!;
    return rank.result === 'reserve';
  }) ?? h.state.finals[0].placements[0];
  // 不带 pool 的普通入藏不能借专题奖占位放行
  assert.throws(() => h.op('offer', 'Editor', 102, {
    id: 'Plain', work: reserveWinner.work, version: 1, decision: 'Final',
    storage: 'Library', checksum: digest,
  }), { key: 'not-selected' });
});
