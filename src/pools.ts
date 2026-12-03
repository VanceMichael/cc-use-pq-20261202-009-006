import { actor, event, frozenDecision, notify, pool, rule, sorted, version } from './model.js';
import type { Desk, FinalAward, Placement, PoolConfig, PoolVerification, PrizePool, Requirement } from './model.js';
import { id, integer, list, object, poolConfig, rank, restrict, string } from './input.js';
import type { Inputs } from './input.js';
import { fingerprint } from './digest.js';

const RANK_WEIGHT = 100_000_000;
const PREF_WEIGHT = 100_000;
const UNLOCKED_MARK = 10_000_000;

interface Edge {
  to: number;
  reverse: number;
  room: number;
  cost: number;
}

class MinCostFlow {
  private readonly graph: Edge[][] = [];

  constructor(size: number) {
    for (let i = 0; i < size; i++) this.graph.push([]);
  }

  join(from: number, to: number, room: number, cost: number) {
    this.graph[from].push({ to, reverse: this.graph[to].length, room, cost });
    this.graph[to].push({ to: from, reverse: this.graph[from].length - 1, room: 0, cost: -cost });
  }

  run(source: number, sink: number) {
    let flow = 0;
    let cost = 0;
    const size = this.graph.length;
    while (true) {
      const distance = new Float64Array(size).fill(Infinity);
      const parentNode = new Int32Array(size).fill(-1);
      const parentEdge = new Int32Array(size).fill(-1);
      const queue: number[] = [source];
      const queued = new Uint8Array(size);
      queued[source] = 1;
      distance[source] = 0;
      for (let head = 0; head < queue.length; head++) {
        const from = queue[head];
        queued[from] = 0;
        this.graph[from].forEach((edge, index) => {
          if (edge.room <= 0) return;
          const next = distance[from] + edge.cost;
          if (next >= distance[edge.to]) return;
          distance[edge.to] = next;
          parentNode[edge.to] = from;
          parentEdge[edge.to] = index;
          if (!queued[edge.to]) {
            queue.push(edge.to);
            queued[edge.to] = 1;
          }
        });
      }
      if (parentNode[sink] < 0) break;
      let node = sink;
      while (node !== source) {
        const from = parentNode[node];
        const edge = this.graph[from][parentEdge[node]];
        edge.room--;
        this.graph[node][edge.reverse].room++;
        node = from;
      }
      flow++;
      cost += distance[sink];
    }
    return { flow, cost };
  }

  /** 求解后判断 from→to 的正向候选边是否被选入（容量已耗尽）。 */
  chosen(from: number, to: number) {
    return this.graph[from].some(edge => edge.to === to && edge.room === 0);
  }
}

export interface Candidate {
  work: string;
  version: number;
  pool: string;
  position: number;
  score: number;
  category: string;
  preference: number;
}

export interface Assignment {
  work: string;
  version: number;
  pool: string;
  position: number;
  preference: number;
  locked: boolean;
}

function latestVerification(state: Desk, work: string, name: string) {
  const rows = state.verifications.filter(item => item.work === work && item.pool === name);
  const latest = rows.at(-1);
  return latest?.eligible === true ? latest : undefined;
}

function liveApplication(state: Desk, work: string, name: string) {
  return state.applications.find(item => item.work === work && item.pool === name &&
    item.withdrawnAt === undefined);
}

/** 作品在某池已谢绝、退出，或已在另一池确认/签定，则该候选边不再参与分配。 */
function edgeBlocked(state: Desk, work: string, name: string) {
  return state.placements.some(row => row.work === work &&
    (row.pool === name
      ? row.status === 'declined' || row.status === 'exited'
      : row.status === 'confirmed' || row.status === 'finalized'));
}

/** 冻结评分 + 原同分顺位在每个奖池内重新排名；未申报或未核验通过的稿件不进入。 */
export function poolCandidates(state: Desk): Candidate[] {
  const decision = state.decisions[0];
  if (!decision) return [];
  const result: Candidate[] = [];
  for (const item of state.pools) {
    const rows = decision.rows.filter(row => (row.result === 'selected' || row.result === 'reserve') &&
      item.categories.includes(row.category) && liveApplication(state, row.work, item.id) &&
      latestVerification(state, row.work, item.id) && !edgeBlocked(state, row.work, item.id));
    // 奖池跨体裁时，沿用冻结的有效评分与原同分顺位（票数、投稿时点、稿件编号）重排。
    rows.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.complete - a.complete ||
      version(state, a.work, a.version).submittedAt - version(state, b.work, b.version).submittedAt ||
      sorted(a.work, b.work));
    rows.forEach((row, index) => {
      result.push({ work: row.work, version: row.version, pool: item.id, position: index + 1,
        score: row.score ?? 0, category: row.category,
        preference: liveApplication(state, row.work, item.id)!.rank });
    });
  }
  return result;
}

function openPoolRow(state: Desk, name: string): PrizePool {
  const item = pool(state, name);
  rule(item.status === 'open', 'pool-closed', '该奖池已关闭，不再办理申报或核验', 409);
  return item;
}

export function openPool(state: Desk, by: string, data: Inputs) {
  actor(state, by, 'editor');
  restrict(data, ['id', 'quota', 'categories', 'demand'], 'pool');
  const config = poolConfig(data, 'pool');
  rule(!state.pools.some(item => item.id === config.id), 'pool-conflict', '该奖池编号已存在', 409);
  rule(state.decisions.length === 0, 'decision-frozen', '冻结后不能再新增奖池', 409);
  const row: PrizePool = { ...config, status: 'open', openedAt: state.now,
    demand: config.demand.map(item => ({ ...item })) };
  state.pools.push(row);
  event(state, by, 'pool-opened', { pool: row.id, quota: row.quota, categories: row.categories });
  return row;
}

export function closePool(state: Desk, by: string, data: Inputs) {
  actor(state, by, 'editor');
  restrict(data, ['id'], 'pool');
  const item = openPoolRow(state, id(data.id, 'pool'));
  rule(state.decisions.length === 0, 'decision-frozen', '冻结后奖池状态不再变更', 409);
  item.status = 'closed';
  item.closedAt = state.now;
  event(state, by, 'pool-closed', { pool: item.id });
  return item;
}

export function applyPool(state: Desk, by: string, data: Inputs) {
  actor(state, by, 'author');
  restrict(data, ['work', 'version', 'pool', 'rank'], 'pool application');
  const work = version(state, id(data.work, 'work'), integer(data.version, 'version', 1, 1000));
  rule(work.authors.includes(by), 'not-author', '只有该稿件作者可申报专题奖', 403);
  rule(work.withdrawnAt === undefined, 'stale-version', '此稿已撤下', 409);
  const item = openPoolRow(state, id(data.pool, 'pool'));
  rule(item.categories.includes(work.category), 'pool-category', '该奖池不接受此体裁来稿', 409);
  rule(state.decisions.length === 0, 'decision-frozen', '冻结后不能再申报专题奖', 409);
  const preference = rank(data.rank, 'rank', state.pools.length);
  const mine = state.applications.filter(row => row.work === work.id && row.withdrawnAt === undefined);
  const ranks = new Map(mine.map(row => [row.pool, row.rank]));
  ranks.set(item.id, preference);
  const values = [...ranks.values()];
  rule(new Set(values).size === values.length, 'duplicate-rank', '同一稿件的奖项优先顺位不得重复', 409);
  rule(values.every(value => value >= 1 && value <= values.length), 'rank-range',
    '优先顺位须从 1 连续编号', 400);
  const previous = mine.find(row => row.pool === item.id);
  if (previous) {
    previous.rank = preference;
    previous.at = state.now;
  } else {
    state.applications.push({ work: work.id, pool: item.id, rank: preference, at: state.now });
  }
  event(state, by, 'pool-application', { work: work.id, pool: item.id, rank: preference }, work.id);
  return { work: work.id, pool: item.id, rank: preference };
}

export function withdrawApplication(state: Desk, by: string, data: Inputs) {
  actor(state, by, 'author');
  restrict(data, ['work', 'version', 'pool', 'reason'], 'pool withdrawal');
  const work = version(state, id(data.work, 'work'), integer(data.version, 'version', 1, 1000));
  rule(work.authors.includes(by), 'not-author', '只有该稿件作者可退出专题奖', 403);
  const item = pool(state, id(data.pool, 'pool'));
  rule(state.finals.length === 0, 'award-finalized', '专题奖结果已签定，不能退出', 409);
  const application = liveApplication(state, work.id, item.id);
  rule(application, 'missing-application', '找不到有效的专题奖申报', 404);
  const reason = string(data.reason, 'reason', 1000);
  application.withdrawnAt = state.now;
  const active = state.placements.find(row => row.work === work.id && row.pool === item.id &&
    (row.status === 'proposed' || row.status === 'confirmed'));
  if (active) {
    active.status = 'exited';
    active.respondedAt = state.now;
    active.reason = reason;
  }
  event(state, by, 'pool-application-withdrawn', { work: work.id, pool: item.id, reason }, work.id);
  return { work: work.id, pool: item.id, withdrawn: true };
}

export function verifyPool(state: Desk, by: string, data: Inputs) {
  actor(state, by, 'editor');
  restrict(data, ['work', 'version', 'pool', 'eligible', 'note'], 'pool verification');
  const work = version(state, id(data.work, 'work'), integer(data.version, 'version', 1, 1000));
  const item = openPoolRow(state, id(data.pool, 'pool'));
  rule(item.categories.includes(work.category), 'pool-category', '该奖池不接受此体裁来稿', 409);
  rule(state.decisions.length === 0, 'decision-frozen', '冻结后不能再变更资格核验', 409);
  rule(typeof data.eligible === 'boolean', 'invalid-choice', 'eligible 须为布尔值', 400);
  const note = string(data.note, 'note', 1000);
  const row: PoolVerification = { work: work.id, pool: item.id, editor: by,
    eligible: data.eligible, note, at: state.now };
  state.verifications.push(row);
  event(state, by, 'pool-verification', { work: work.id, pool: item.id, eligible: row.eligible }, work.id);
  for (const author of work.authors) {
    notify(state, author, 'pool-verification-' + (row.eligible ? 'eligible' : 'rejected'), item.id);
  }
  return { work: work.id, pool: item.id, eligible: row.eligible, at: row.at };
}

function lockedPlacements(state: Desk) {
  return state.placements.filter(row => row.status === 'confirmed' || row.status === 'finalized');
}

interface SolvedPlan {
  cost: number;
  assignments: Assignment[];
}

/**
 * 用最小费用最大流求全局最优占位。
 * 费用编码保证：排名位次优先于作者顺位，作者顺位再优先于确定性次序；
 * 已确认占位带零附加费，未确认边附加 UNLOCKED_MARK，使求解尽量保留锁定结果。
 * 网络先求最大流（用满可达成名额），再在同流量下取最小费用。
 */
function solve(state: Desk, candidates: Candidate[],
  locked: Map<string, Placement>, disabled: Set<string>): SolvedPlan {
  const usable = candidates.filter(item => !disabled.has(item.work + '|' + item.pool));
  const workIds = [...new Set(usable.map(item => item.work))].sort(sorted);
  const poolIds = [...new Set(usable.map(item => item.pool))].sort(sorted);
  const source = 0;
  const workStart = 1;
  const poolStart = workStart + workIds.length;
  const sink = poolStart + poolIds.length;
  const network = new MinCostFlow(sink + 1);
  const workIndex = new Map(workIds.map((id, index) => [id, index]));
  const poolIndex = new Map(poolIds.map((id, index) => [id, index]));
  // 每份稿件最多在一个奖池占位；全局最大流仍会尽量用满各池名额。
  for (const id of workIds) {
    network.join(source, workStart + workIndex.get(id)!, 1, 0);
  }
  for (const id of poolIds) {
    network.join(poolStart + poolIndex.get(id)!, sink, pool(state, id).quota, 0);
  }
  const links: { candidate: Candidate; locked: boolean; from: number; to: number }[] = [];
  for (const candidate of usable) {
    const key = candidate.work + '|' + candidate.pool;
    const isLocked = locked.has(key);
    const from = workStart + workIndex.get(candidate.work)!;
    const to = poolStart + poolIndex.get(candidate.pool)!;
    const cost = candidate.position * RANK_WEIGHT + candidate.preference * PREF_WEIGHT +
      (isLocked ? 0 : UNLOCKED_MARK);
    network.join(from, to, 1, cost);
    links.push({ candidate, locked: isLocked, from, to });
  }
  const solved = network.run(source, sink);
  const assignments = links.filter(link => network.chosen(link.from, link.to)).map(link => ({
    work: link.candidate.work, version: link.candidate.version, pool: link.candidate.pool,
    position: link.candidate.position, preference: link.candidate.preference, locked: link.locked,
  }));
  return { cost: solved.cost, assignments };
}

function readDisable(data: Inputs) {
  const rows = data.disable === undefined ? [] : list(data.disable, 'disable', 0, 60,
    (entry, path) => {
      const value = object(entry, path);
      restrict(value, ['work', 'pool'], path);
      return { work: id(value.work, path + '.work'), pool: id(value.pool, path + '.pool') };
    });
  return new Set(rows.map(item => item.work + '|' + item.pool));
}

interface Alternative {
  signature: string;
  costDelta: number;
  filled: number;
  assignments: Assignment[];
  moves: { work: string; pool: string; position: number; preference: number; kind: 'enters' | 'leaves' }[];
}

function alternativePlans(state: Desk, candidates: Candidate[],
  locked: Map<string, Placement>, primary: Assignment[], hardDisabled: Set<string>): Alternative[] {
  const primaryKeys = new Set(primary.map(item => item.work + '|' + item.pool));
  const base = solve(state, candidates, locked, hardDisabled);
  const seen = new Set([fingerprint(primary.map(item => [item.work, item.pool]))]);
  const results: Alternative[] = [];
  const tried = new Set<string>();
  for (const candidate of candidates) {
    const key = candidate.work + '|' + candidate.pool;
    if (locked.has(key) || hardDisabled.has(key) || tried.has(key)) continue;
    tried.add(key);
    const solved = solve(state, candidates, locked, new Set([...hardDisabled, key]));
    const signature = fingerprint(solved.assignments.map(item => [item.work, item.pool]));
    if (seen.has(signature)) continue;
    seen.add(signature);
    const nextKeys = new Set(solved.assignments.map(item => item.work + '|' + item.pool));
    const moves: Alternative['moves'] = [];
    for (const item of solved.assignments) {
      if (!primaryKeys.has(item.work + '|' + item.pool)) {
        moves.push({ work: item.work, pool: item.pool, position: item.position,
          preference: item.preference, kind: 'enters' });
      }
    }
    for (const item of primary) {
      if (!nextKeys.has(item.work + '|' + item.pool)) {
        moves.push({ work: item.work, pool: item.pool, position: item.position,
          preference: item.preference, kind: 'leaves' });
      }
    }
    moves.sort((a, b) => sorted(a.kind, b.kind) || sorted(a.work, b.work) || sorted(a.pool, b.pool));
    results.push({ signature, costDelta: solved.cost - base.cost,
      filled: solved.assignments.length, assignments: solved.assignments, moves });
    if (results.length >= 5) break;
  }
  return results;
}

export function previewAwards(state: Desk, by: string, data: Inputs) {
  actor(state, by, 'editor');
  restrict(data, ['disable'], 'award preview');
  frozenDecision(state);
  const disabled = readDisable(data);
  const candidates = poolCandidates(state);
  const lockedRows = lockedPlacements(state);
  const locked = new Map(lockedRows.map(row => [row.work + '|' + row.pool, row]));
  for (const key of disabled) {
    rule(!locked.has(key), 'placement-locked', '已确认的占位不能从方案中剔除', 409);
  }
  const plan = solve(state, candidates, locked, disabled);
  const capacity = state.pools.reduce((sum, item) => sum + item.quota, 0);
  const planView = { filled: plan.assignments.length, cost: plan.cost,
    assignments: plan.assignments.sort((a, b) =>
      sorted(a.pool, b.pool) || a.position - b.position || sorted(a.work, b.work)),
    locked: lockedRows.map(row => ({ work: row.work, pool: row.pool })) };
  const alternatives = alternativePlans(state, candidates, locked, plan.assignments, disabled);
  // basis 只覆盖版本与方案内容，不含只读时钟；同一台账版本下重算结果稳定。
  const basis = fingerprint({ revision: state.revision, candidates, capacity,
    plan: planView, alternatives: alternatives.map(item => item.signature) });
  return { revision: state.revision, asOf: state.now, candidates, capacity,
    plan: planView, alternatives, basis };
}

export function proposeAwards(state: Desk, by: string, data: Inputs) {
  actor(state, by, 'editor');
  restrict(data, ['revision', 'basis', 'disable'], 'award proposal');
  frozenDecision(state);
  rule(state.finals.length === 0, 'award-finalized', '专题奖结果已签定', 409);
  const revision = integer(data.revision, 'revision', 0, Number.MAX_SAFE_INTEGER);
  rule(state.revision === revision, 'plan-stale', '奖池方案前件已更新，需重新预览', 409);
  const disabled = readDisable(data);
  const preview = previewAwards(state, by, { disable: data.disable ?? [] });
  rule(data.basis === preview.basis, 'plan-stale', '奖池候选或确认状态已经改变', 409);
  const candidates = poolCandidates(state);
  const lockedRows = lockedPlacements(state);
  const locked = new Map(lockedRows.map(row => [row.work + '|' + row.pool, row]));
  for (const key of disabled) {
    rule(!locked.has(key), 'placement-locked', '已确认的占位不能从方案中剔除', 409);
  }
  const solved = solve(state, candidates, locked, disabled);
  const chosenKeys = new Set(solved.assignments.map(item => item.work + '|' + item.pool));
  const round = 1 + Math.max(0, ...state.placements.map(row => row.round));
  for (const row of state.placements) {
    if (row.status !== 'proposed') continue;
    if (!chosenKeys.has(row.work + '|' + row.pool)) {
      row.status = 'superseded';
      row.respondedAt = state.now;
      row.reason = '新一轮分配让位';
    }
  }
  const proposed: Placement[] = [];
  for (const item of solved.assignments) {
    const existing = state.placements.find(row => row.work === item.work && row.pool === item.pool &&
      (row.status === 'confirmed' || row.status === 'finalized' || row.status === 'proposed'));
    if (existing) continue;
    const row: Placement = { work: item.work, version: item.version, pool: item.pool,
      position: item.position, preference: item.preference, round, status: 'proposed', at: state.now };
    state.placements.push(row);
    proposed.push(row);
    const work = version(state, item.work, item.version);
    for (const author of work.authors) notify(state, author, 'award-proposed', item.pool);
  }
  event(state, by, 'awards-proposed', { round, basis: preview.basis,
    proposed: proposed.map(row => ({ work: row.work, pool: row.pool })) });
  return {
    round, basis: preview.basis,
    proposed: proposed.map(row => ({ work: row.work, pool: row.pool })),
    pending: state.placements.filter(row => row.status === 'proposed')
      .map(row => ({ work: row.work, pool: row.pool })),
  };
}

function authorPlacement(state: Desk, by: string, data: Inputs) {
  const work = version(state, id(data.work, 'work'), integer(data.version, 'version', 1, 1000));
  rule(work.authors.includes(by), 'not-author', '只有该稿件作者可回应专题奖占位', 403);
  const item = pool(state, id(data.pool, 'pool'));
  const row = state.placements.find(entry => entry.work === work.id && entry.pool === item.id &&
    entry.status === 'proposed');
  rule(row, 'missing-placement', '找不到可回应的专题奖占位', 404);
  return { row, work, item };
}

export function confirmAward(state: Desk, by: string, data: Inputs) {
  actor(state, by, 'author');
  restrict(data, ['work', 'version', 'pool'], 'placement response');
  const { row } = authorPlacement(state, by, data);
  row.status = 'confirmed';
  row.respondedAt = state.now;
  event(state, by, 'award-confirmed', { work: row.work, pool: row.pool }, row.work);
  for (const editor of state.policy.actors.filter(person => person.role === 'editor')) {
    notify(state, editor.id, 'award-confirmed', row.pool);
  }
  return { work: row.work, pool: row.pool, status: row.status };
}

export function declineAward(state: Desk, by: string, data: Inputs) {
  actor(state, by, 'author');
  restrict(data, ['work', 'version', 'pool', 'reason'], 'placement decline');
  const { row } = authorPlacement(state, by, data);
  const reason = string(data.reason, 'reason', 1000);
  row.status = 'declined';
  row.respondedAt = state.now;
  row.reason = reason;
  event(state, by, 'award-declined', { work: row.work, pool: row.pool, reason }, row.work);
  for (const editor of state.policy.actors.filter(person => person.role === 'editor')) {
    notify(state, editor.id, 'award-declined', row.pool);
  }
  return { work: row.work, pool: row.pool, status: row.status };
}

export function finalizeAwards(state: Desk, by: string, data: Inputs) {
  actor(state, by, 'editor');
  restrict(data, ['id', 'decision', 'allowVacancies'], 'award finalization');
  const decision = frozenDecision(state);
  rule(id(data.decision, 'decision') === decision.id, 'missing-decision', '签定须对应已冻结的评选决议', 409);
  const key = id(data.id, 'finalization');
  rule(state.finals.length === 0, 'award-finalized', '专题奖结果只能签定一次', 409);
  rule(!state.finals.some(row => row.id === key), 'award-finalized', '该签定编号已使用', 409);
  rule(!state.placements.some(row => row.status === 'proposed'),
    'placement-pending', '仍有未确认的专题奖占位', 409);
  rule(typeof (data.allowVacancies ?? false) === 'boolean', 'invalid-choice',
    'allowVacancies 须为布尔值', 400);
  const allowVacancies = data.allowVacancies === true;
  const candidates = poolCandidates(state);
  const lockedRows = lockedPlacements(state);
  const locked = new Map(lockedRows.map(row => [row.work + '|' + row.pool, row]));
  const optimal = solve(state, candidates, locked, new Set());
  const confirmedKeys = new Set(lockedRows.map(row => row.work + '|' + row.pool));
  const reachable = optimal.assignments.filter(item => !confirmedKeys.has(item.work + '|' + item.pool));
  rule(allowVacancies || reachable.length === 0, 'vacancies-available',
    '仍有名额可分配；请重新提出方案，或显式允许空缺', 409);
  for (const row of lockedRows) {
    row.status = 'finalized';
    row.respondedAt = state.now;
  }
  const placements = lockedRows.map(row => ({ work: row.work, version: row.version,
    pool: row.pool, position: row.position }))
    .sort((a, b) => sorted(a.pool, b.pool) || a.position - b.position || sorted(a.work, b.work));
  const body = { id: key, decision: decision.id, at: state.now, placements };
  const row: FinalAward = { ...body, digest: fingerprint(body) };
  state.finals.push(row);
  event(state, by, 'awards-finalized', { id: key, decision: decision.id, digest: row.digest,
    placements: placements.map(item => ({ work: item.work, pool: item.pool })) });
  for (const item of placements) {
    const work = version(state, item.work, item.version);
    for (const author of work.authors) notify(state, author, 'award-finalized', item.pool);
  }
  return row;
}

export function awardForWork(state: Desk, work: string, poolName: string) {
  const finalized = state.finals[0];
  if (!finalized) return undefined;
  return finalized.placements.find(item => item.work === work && item.pool === poolName);
}

export function poolDemand(state: Desk, name: string): Requirement[] {
  return pool(state, name).demand;
}

export function poolBoard(state: Desk, by: string) {
  actor(state, by, 'editor');
  const decision = state.decisions[0]?.id ?? null;
  const rows = state.pools.map(item => ({
    ...item,
    applications: state.applications.filter(row => row.pool === item.id && row.withdrawnAt === undefined)
      .map(row => ({ work: row.work, rank: row.rank, at: row.at })),
    verifications: state.verifications.filter(row => row.pool === item.id)
      .map(row => ({ work: row.work, eligible: row.eligible, editor: row.editor, at: row.at })),
    placements: state.placements.filter(row => row.pool === item.id)
      .map(row => ({ work: row.work, position: row.position, status: row.status, round: row.round })),
  }));
  const body = { asOf: state.now, revision: state.revision, decision,
    finalized: state.finals[0]?.id ?? null, pools: rows };
  return { ...body, digest: fingerprint(body) };
}

export function authorAwards(state: Desk, work: string) {
  return {
    decision: state.decisions[0]?.id ?? null,
    applications: state.applications.filter(row => row.work === work),
    verifications: state.verifications.filter(row => row.work === work)
      .map(row => ({ pool: row.pool, eligible: row.eligible, at: row.at })),
    placements: state.placements.filter(row => row.work === work)
      .map(row => ({ pool: row.pool, position: row.position, preference: row.preference,
        status: row.status, round: row.round, respondedAt: row.respondedAt ?? null })),
    finalized: state.finals[0]?.placements.filter(row => row.work === work) ?? [],
  };
}

export type { PoolConfig };
