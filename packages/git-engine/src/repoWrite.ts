/**
 * The graph's write operations (checkout, cherry-pick, revert, reset, tag, branch, merge, rebase).
 * Only these ops exist: argv is built here from typed fields, never from a string the webview sends,
 * names are validated with `git check-ref-format`, and `--end-of-options` keeps a name from being read
 * as an option. The host confirms each op with the user before sending it.
 */
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import type { RepoWriteOp, RepoWriteResult } from '@gvx/protocol';
import { GitError, type Git } from './git';
import { resolveRepo } from './repo';

const SHA = /^[0-9a-f]{40}$/;
/** Files git leaves in the git dir while a merge, cherry-pick, revert or rebase waits for conflicts. */
const STOPPED_MARKERS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'];

class WriteError extends Error {
  constructor(
    message: string,
    readonly code: 'invalid' | 'conflict' | 'would-overwrite' | 'git',
  ) {
    super(message);
  }
}

/** A git invocation of an op. */
export interface WriteStep {
  args: string[];
  env?: Record<string, string>;
  input?: string;
}

/**
 * Paths on stdin (Windows limits the command line), NUL-separated so any name works, and never read as globs.
 */
const withPaths = (args: string[], paths: string[]): WriteStep => {
  if (!paths.length || paths.some((p) => !p || p.includes('\0'))) throw new WriteError('No files given', 'invalid');
  return { args: [...args, '--pathspec-from-file=-', '--pathspec-file-nul'], input: paths.join('\0'), env: { GIT_LITERAL_PATHSPECS: '1' } };
};

/** Pathspec for one exact path: never read as an option (after --) nor as a glob (literal magic). */
const literal = (p: string) => `:(literal)${p}`;

/** The git invocations for an op, after its fields were checked. Exported for tests. */
export function writeSteps(op: RepoWriteOp): WriteStep[] {
  switch (op.kind) {
    case 'takeSide':
      return [{ args: ['checkout', `--${op.side === 'ours' ? 'ours' : 'theirs'}`, '--', literal(op.path)] }, { args: ['add', '--', literal(op.path)] }];
    case 'markResolved':
      return [{ args: ['add', '--', literal(op.path)] }];
    case 'deleteFile':
      return [{ args: ['rm', '-q', '--', literal(op.path)] }];
    case 'stage':
      return [withPaths(['add', '-A'], op.paths)];
    case 'unstage':
      return [withPaths(['reset', '-q'], op.paths)];
    case 'discard':
      return [withPaths(['restore', '--worktree'], op.paths)];
    case 'continue':
    case 'skip':
    case 'abort': {
      // Continuing must not open an editor: keep the message git prepared.
      const env = { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' };
      if (op.op === 'merge') {
        if (op.kind === 'skip') throw new WriteError('A merge cannot skip a commit', 'invalid');
        return [{ args: op.kind === 'continue' ? ['commit', '--no-edit'] : ['merge', '--abort'], env }];
      }
      const cmd = op.op === 'rebase' ? 'rebase' : op.op;
      if (!['rebase', 'cherry-pick', 'revert'].includes(cmd)) throw new WriteError(`Unknown operation ${op.op}`, 'invalid');
      return [{ args: [cmd, `--${op.kind}`], env }];
    }
    default:
      return [{ args: writeArgs(op) }];
  }
}

/** argv for a single-command op, after its fields were checked. Exported for tests. */
export function writeArgs(op: RepoWriteOp): string[] {
  const sha = (s: string) => {
    if (!SHA.test(s)) throw new WriteError(`Not a full commit id: ${s}`, 'invalid');
    return s;
  };
  const mainline = (m: number | undefined) => (m === undefined ? [] : ['-m', String(Math.max(1, Math.floor(m)))]);
  switch (op.kind) {
    case 'checkout':
      return ['switch', '--end-of-options', op.branch];
    case 'checkoutRemote':
      if (!/^[^-/][^/]*\/./.test(op.remote)) throw new WriteError(`Not a remote branch: ${op.remote}`, 'invalid');
      return ['switch', '--track', '--end-of-options', op.remote];
    case 'stashPush':
      return ['stash', 'push', '--include-untracked', ...(op.message ? ['-m', op.message] : [])];
    case 'stashApply':
    case 'stashPop':
    case 'stashDrop': {
      if (!Number.isInteger(op.index) || op.index < 0) throw new WriteError(`Not a stash: ${op.index}`, 'invalid');
      const name = `stash@{${op.index}}`;
      return op.kind === 'stashDrop' ? ['stash', 'drop', name] : ['stash', op.kind === 'stashPop' ? 'pop' : 'apply', name];
    }
    case 'checkoutDetached':
      return ['switch', '--detach', '--end-of-options', sha(op.sha)];
    case 'branch':
      return op.checkout ? ['switch', '-c', op.name, sha(op.sha)] : ['branch', '--end-of-options', op.name, sha(op.sha)];
    case 'tag':
      return op.message ? ['tag', '-a', '-m', op.message, '--end-of-options', op.name, sha(op.sha)] : ['tag', '--end-of-options', op.name, sha(op.sha)];
    case 'cherryPick':
      return ['cherry-pick', ...mainline(op.mainline), '--end-of-options', sha(op.sha)];
    case 'revert':
      return ['revert', '--no-edit', ...mainline(op.mainline), '--end-of-options', sha(op.sha)];
    case 'reset':
      if (!['soft', 'mixed', 'hard'].includes(op.mode)) throw new WriteError(`Unknown reset mode ${op.mode}`, 'invalid');
      // git reset rejects --end-of-options (seen in 2.39); a validated 40-hex id cannot be read as an option.
      return ['reset', `--${op.mode}`, sha(op.sha)];
    case 'merge':
      return ['merge', '--no-edit', '--end-of-options', op.branch];
    case 'rebase':
      return ['rebase', '--end-of-options', op.upstream, op.branch];
    case 'deepen':
      return ['fetch', `--deepen=${Math.max(1, Math.min(1_000_000, Math.floor(op.by)))}`];
    default:
      throw new WriteError(`${op.kind} is not a single git command`, 'invalid');
  }
}

/** Ref names an op creates or reads, with the check-ref-format form each must pass. */
function namesOf(op: RepoWriteOp): string[][] {
  switch (op.kind) {
    case 'checkout':
    case 'merge':
      return [['--branch', op.branch]];
    case 'checkoutRemote':
      return [[`refs/remotes/${op.remote}`]];
    case 'branch':
      return [['--branch', op.name]];
    case 'tag':
      return [[`refs/tags/${op.name}`]];
    case 'rebase':
      return [['--branch', op.upstream], ['--branch', op.branch]];
    default:
      return [];
  }
}

export async function repoWrite(git: Git, root: string, op: RepoWriteOp): Promise<RepoWriteResult> {
  for (const args of namesOf(op)) {
    const name = args.at(-1)!;
    // Names that only contain a remote prefix (origin/main) are valid branch arguments too.
    if (name.startsWith('-') || (await git.tryText(['check-ref-format', ...args], { cwd: root })) === null) {
      throw new WriteError(`Not a valid name: ${name}`, 'invalid');
    }
  }
  if (op.kind === 'stashApply' || op.kind === 'stashPop' || op.kind === 'stashDrop') {
    // Stashes are numbered from the newest: a stash made meanwhile would shift this one.
    const now = (await git.tryText(['rev-parse', '--verify', '-q', `stash@{${op.index}}`], { cwd: root }))?.trim();
    if (!now || now !== op.sha) throw new WriteError('The stash list changed. Try again.', 'invalid');
  }
  const steps = writeSteps(op);
  const repo = await resolveRepo(git, root);
  const inProgress = () => (repo ? STOPPED_MARKERS.filter((f) => existsSync(path.join(repo.gitDir, f))) : []);
  const before = inProgress();
  try {
    // No signal: a write is never killed halfway.
    let output = '';
    for (const step of steps) output += (await git.text(step.args, { cwd: root, env: step.env, input: step.input })).trim();
    return { output };
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    // A conflict is this op stopping halfway: a marker that was not there before it ran.
    const stopped = inProgress().some((f) => !before.includes(f));
    const refused = (op.kind === 'checkout' || op.kind === 'checkoutRemote' || op.kind === 'checkoutDetached') && /would be overwritten by checkout/.test(e.stderr);
    // A stash that conflicts leaves no marker; git reports the conflicts on stdout and keeps the stash.
    const unmerged = (op.kind === 'stashApply' || op.kind === 'stashPop') && !!(await git.tryText(['ls-files', '-u'], { cwd: root }));
    throw new WriteError(e.stderr.trim() || e.message, stopped || unmerged ? 'conflict' : refused ? 'would-overwrite' : 'git');
  }
}
