import { describe, expect, it } from 'vitest';
import type { GraphRef } from '@gvx/protocol';
import { choiceGroups, filterLabel, searchChoices } from './branchFilter';

const ref = (kind: GraphRef['kind'], name: string): GraphRef => ({ kind, name, sha: '0'.repeat(40), row: 0 }) as GraphRef;
const all = choiceGroups([
  ref('branch', 'maintenance'),
  ref('branch', 'main'),
  ref('branch', 'feature/Login-form'),
  ref('branch', 'old/fix-domain'),
  ref('remote', 'origin/main'),
  ref('tag', 'main-1.0'),
]);
const labels = (q: string, max?: number) => searchChoices(all, q, max).groups.map((g) => [g.label, ...g.choices.map((c) => c.label)]);

describe('branch filter choices', () => {
  it('lists the views, then branches by name, without tags', () => {
    expect(labels('')).toEqual([
      ['View', 'All branches', 'Current branch', 'Active file'],
      ['Branches', 'feature/Login-form', 'main', 'maintenance', 'old/fix-domain'],
      ['Remote branches', 'origin/main'],
    ]);
  });

  it('puts the best match first', () => {
    expect(labels('main')).toEqual([
      ['Branches', 'main', 'maintenance', 'old/fix-domain'],
      ['Remote branches', 'origin/main'],
    ]);
    expect(labels('fi')).toEqual([['Branches', 'old/fix-domain'], ['View', 'Active file']]);
  });

  it('matches words in any order and case', () => {
    expect(labels(' FORM  feature ')).toEqual([['Branches', 'feature/Login-form']]);
    expect(searchChoices(all, 'nope')).toEqual({ groups: [], total: 0 });
  });

  it('caps what is shown but counts everything', () => {
    expect(labels('main', 2)).toEqual([['Branches', 'main', 'maintenance']]);
    expect(searchChoices(all, 'main', 2).total).toBe(4);
  });

  it('names a saved branch before the refs load', () => {
    expect(filterLabel('ref:refs/heads/feature/x')).toBe('feature/x');
    expect(filterLabel('ref:refs/remotes/origin/x')).toBe('origin/x');
    expect(filterLabel('all')).toBe('All branches');
  });
});
