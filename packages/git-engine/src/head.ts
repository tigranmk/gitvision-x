/**
 * What a branch switch needs to know at once, read from files under .git with no git process: where HEAD
 * is now, and which branches were checked out lately (from HEAD's reflog).
 */
import { access, open, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import type { RepoHead } from '@gvx/protocol';
import type { Git } from './git';
import { readHeadSha } from './repo';

type Dirs = { gitDir: string; commonDir: string };

const BRANCH_REF = 'ref: refs/heads/';
/** The reflog grows without bound; the last switches are at its end. */
const REFLOG_TAIL = 64 * 1024;

export async function readHead(git: Git, root: string, dirs: Dirs, signal?: AbortSignal): Promise<RepoHead> {
  const [text, fromFiles, busy] = await Promise.all([
    readFile(path.join(dirs.gitDir, 'HEAD'), 'utf8').catch(() => ''),
    readHeadSha(dirs.gitDir, dirs.commonDir),
    // git holds index.lock while it rewrites the working tree, and moves HEAD last.
    access(path.join(dirs.gitDir, 'index.lock')).then(() => true, () => false),
  ]);
  const ref = text.trim();
  // reftable keeps a placeholder in HEAD ("ref: refs/heads/.invalid"): ask git.
  if (ref === `${BRANCH_REF}.invalid` || !ref) {
    const [sha, branch] = await Promise.all([
      git.tryText(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], { cwd: root, signal }),
      git.tryText(['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: root, signal }),
    ]);
    return { sha: sha?.trim() || null, branch: branch?.trim() || null, busy };
  }
  return { sha: fromFiles, branch: ref.startsWith(BRANCH_REF) ? ref.slice(BRANCH_REF.length) : null, busy };
}

/** Names HEAD was moved from or to by checkouts, latest first, without the current branch. May include deleted ones. */
export async function recentBranches(gitDir: string, current: string | null): Promise<string[]> {
  return parseReflog(await tail(path.join(gitDir, 'logs', 'HEAD'), REFLOG_TAIL), current);
}

export function parseReflog(log: string, current: string | null): string[] {
  const names = new Set<string>();
  for (const line of log.split('\n').reverse()) {
    const m = /\tcheckout: moving from (\S+) to (\S+)$/.exec(line);
    if (!m) continue;
    for (const name of [m[2]!, m[1]!]) if (!/^[0-9a-f]{40}$/.test(name)) names.add(name);
  }
  if (current) names.delete(current);
  return [...names];
}

async function tail(file: string, bytes: number): Promise<string> {
  const f = await open(file, 'r').catch(() => null);
  if (!f) return '';
  try {
    const { size } = await f.stat();
    const length = Math.min(size, bytes);
    const { buffer, bytesRead } = await f.read(Buffer.alloc(length), 0, length, size - length);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await f.close();
  }
}
