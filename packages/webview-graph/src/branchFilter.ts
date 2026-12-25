import type { GraphRef } from '@gvx/protocol';

/** Which commits the graph shows. `ref:<full ref name>` is one branch's history. */
export type Filter = 'all' | 'branch' | 'file' | `ref:refs/${string}`;
export interface Choice {
  value: Filter;
  label: string;
}
export interface ChoiceGroup {
  label: string;
  choices: Choice[];
}

/** Options drawn at once. Beyond this nobody scrolls: typing narrows the list. */
export const MAX_SHOWN = 200;

const VIEWS: Choice[] = [
  { value: 'all', label: 'All branches' },
  { value: 'branch', label: 'Current branch' },
  { value: 'file', label: 'Active file' },
];

export const refFilter = (r: GraphRef): Filter => `ref:refs/${r.kind === 'branch' ? 'heads' : 'remotes'}/${r.name}`;

/** Works before the refs have loaded, too: a branch's name is in its filter. */
export const filterLabel = (f: Filter): string =>
  VIEWS.find((v) => v.value === f)?.label ?? f.replace(/^ref:refs\/(heads|remotes)\//, '');

/** Every choice: the fixed views, then local and remote branches by name. */
export function choiceGroups(refs: GraphRef[]): ChoiceGroup[] {
  const { compare } = new Intl.Collator();
  const of = (kind: GraphRef['kind']) =>
    refs
      .filter((r) => r.kind === kind)
      .map((r) => ({ value: refFilter(r), label: r.name }))
      .sort((a, b) => compare(a.label, b.label));
  return [
    { label: 'View', choices: VIEWS },
    { label: 'Branches', choices: of('branch') },
    { label: 'Remote branches', choices: of('remote') },
  ];
}

/**
 * The choices whose name has every word of `query`, in any order and case. While searching, branches come before
 * the fixed views, and in each group an exact name, then a name (or a part after a slash) that starts with the
 * query, comes first. At most `max` are returned; `total` counts them all.
 */
export function searchChoices(all: ChoiceGroup[], query: string, max = MAX_SHOWN): { groups: ChoiceGroup[]; total: number } {
  const q = query.trim().toLowerCase();
  let groups = all;
  if (q) {
    const words = q.split(/\s+/);
    const rank = (label: string) => (label === q ? 0 : label.startsWith(q) || label.includes(`/${q}`) ? 1 : 2);
    groups = [...all.slice(1), ...all.slice(0, 1)].map((g) => ({
      label: g.label,
      choices: g.choices
        .map((choice) => ({ choice, name: choice.label.toLowerCase() }))
        .filter(({ name }) => words.every((w) => name.includes(w)))
        .sort((a, b) => rank(a.name) - rank(b.name))
        .map(({ choice }) => choice),
    }));
  }
  const total = groups.reduce((n, g) => n + g.choices.length, 0);
  let left = max;
  const shown: ChoiceGroup[] = [];
  for (const g of groups) {
    const choices = g.choices.slice(0, left);
    left -= choices.length;
    if (choices.length) shown.push({ label: g.label, choices });
  }
  return { groups: shown, total };
}
