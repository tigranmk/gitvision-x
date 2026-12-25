/** Uncommitted changes and stashes, for the graph's working tree panel. */
import type { ChangedFile, StashEntry, WorkingTree } from '@gvx/protocol';
import type { Git } from './git';

/** Per list. A panel is no use past this, and a forgotten .gitignore can list hundreds of thousands. */
const MAX_FILES = 2000;

export async function workingTree(git: Git, root: string, signal?: AbortSignal): Promise<WorkingTree> {
  const [status, stashes] = await Promise.all([
    git.text(['status', '--porcelain=v2', '-z'], { cwd: root, signal }),
    // Exits non-zero when there are no commits yet.
    git.tryText(['stash', 'list', '-z', '--format=%H%x1f%ct%x1f%gs'], { cwd: root, signal }),
  ]);
  const { staged, unstaged } = parseStatus(status);
  return {
    staged: staged.slice(0, MAX_FILES),
    unstaged: unstaged.slice(0, MAX_FILES),
    stagedTotal: staged.length,
    unstagedTotal: unstaged.length,
    stashes: parseStashes(stashes ?? ''),
  };
}

/** `git status --porcelain=v2 -z`: a file changed in both the index and the working tree is in both lists. */
export function parseStatus(out: string): { staged: ChangedFile[]; unstaged: ChangedFile[] } {
  const staged: ChangedFile[] = [];
  const unstaged: ChangedFile[] = [];
  const records = out.split('\0');
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    const type = rec[0];
    if (type === '?') {
      unstaged.push({ path: rec.slice(2), status: '?' });
      continue;
    }
    // "1 XY sub mH mI mW hH hI path", "2 … Xscore path" (then the old path), "u XY sub m1 m2 m3 mW h1 h2 h3 path".
    const fields = type === '1' ? 8 : type === '2' ? 9 : type === 'u' ? 10 : 0;
    if (!fields) continue;
    const path = rec.split(' ').slice(fields).join(' ');
    if (type === 'u') {
      unstaged.push({ path, status: 'U' });
      continue;
    }
    const oldPath = type === '2' ? records[++i] : undefined;
    const [x, y] = [rec[2]!, rec[3]!];
    const entry = (status: string): ChangedFile => ({ path, status, ...(oldPath && (status === 'R' || status === 'C') ? { oldPath } : {}) });
    if (x !== '.') staged.push(entry(x));
    if (y !== '.') unstaged.push(entry(y));
  }
  return { staged, unstaged };
}

function parseStashes(out: string): StashEntry[] {
  return out
    .split('\0')
    .filter(Boolean)
    .map((rec, index) => {
      const [sha = '', time = '0', message = ''] = rec.split('\x1f');
      return { index, sha, time: Number(time), message };
    });
}
