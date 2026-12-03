import type { Inputs } from '../src/input.js';
import type { Policy, Requirement } from '../src/model.js';
import { samplePolicy } from '../src/sample.js';

/** 带青年奖、地区奖两个开放奖池的规程，评委可承接 4 份稿件。 */
export function prizePolicy(overrides: Inputs = {}): Policy {
  const base = structuredClone(samplePolicy);
  return {
    ...base,
    id: 'PrizeEdition',
    panelSize: 3,
    minimumScores: 2,
    qualifyingScore: 70,
    pools: [
      { id: 'Youth', quota: 1, categories: ['novel', 'short'],
        demand: [{ language: 'zh', use: 'reading-room', region: 'Local', starts: 140, ends: 300 }] },
      { id: 'Regional', quota: 1, categories: ['novel', 'short'],
        demand: [{ language: 'zh', use: 'reading-room', region: 'Local', starts: 140, ends: 260 }] },
    ],
    actors: base.actors.map(person => person.role === 'reviewer' ? { ...person, load: 4 } : person),
    ...overrides,
  } as Policy;
}

export const youthNeed: Requirement = { language: 'zh', use: 'reading-room', region: 'Local', starts: 140, ends: 300 };
export const regionalNeed: Requirement = { language: 'zh', use: 'reading-room', region: 'Local', starts: 140, ends: 260 };
