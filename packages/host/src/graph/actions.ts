/**
 * Graph write actions: the commit context menu (checkout, create branch, tag, cherry-pick, revert, reset,
 * compare) and branch drag-and-drop (merge or rebase). Every write is confirmed first; git runs in the
 * engine, which accepts only these typed operations.
 */
import * as path from 'node:path';
import * as vscode from 'vscode';
import { RpcError, type RepoRefs, type RepoWriteOp } from '@gvx/protocol';
import type { WorkerPool } from '@gvx/git-engine';
import type { GitAPI } from '../gitApi';
import { gitUri } from '../gitUri';
import type { RepoRegistry } from '../repoRegistry';
import { confirm, input, pick } from '../ui';

/** What a commit row puts in `data-vscode-context` (and the menu passes back to the command). */
export interface CommitMenuContext {
  webviewSection: 'commit';
  root: string;
  sha: string;
  subject: string;
  /** Number of parents (merges need a mainline for cherry-pick and revert). */
  parents: number;
}

export interface BranchDrop {
  root: string;
  source: { name: string; kind: 'branch' | 'remote' };
  target: { name: string; kind: 'branch' | 'remote' };
}

const short = (sha: string) => sha.slice(0, 7);
/** Commits per "Fetch more" in a shallow clone. */
const FETCH_MORE = 100;
const quote = (s: string) => `"${s.length > 60 ? `${s.slice(0, 59)}…` : s}"`;

export class GraphActions implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  /** For tests: the last operation sent to the engine and how it ended. */
  lastWrite: { op: RepoWriteOp; output?: string; error?: string; code?: string } | null = null;
  private readonly _onDidWrite = new vscode.EventEmitter<string>();
  /** A git operation finished (or failed) in the repo with this root. */
  readonly onDidWrite = this._onDidWrite.event;

  constructor(
    private readonly pool: WorkerPool,
    private readonly repos: RepoRegistry,
    private readonly gitApi: () => GitAPI | undefined,
    /** The repo of the active editor, or null. */
    private readonly activeRoot: () => string | null,
  ) {
    const cmd = (id: string, fn: (c: CommitMenuContext) => Promise<unknown>) =>
      vscode.commands.registerCommand(id, (c: CommitMenuContext) => (c?.sha ? fn(c) : undefined));
    this.disposables.push(
      this._onDidWrite,
      // From the palette, or the Source Control title bar (which passes its repository).
      vscode.commands.registerCommand('gitvision.switchBranch', (scm?: vscode.SourceControl) => this.withRepo(scm, (root) => this.switchBranch(root))),
      vscode.commands.registerCommand('gitvision.stash', (scm?: vscode.SourceControl) => this.withRepo(scm, (root) => this.stash({ root, action: 'push' }))),
      cmd('gitvision.graph.checkout', (c) => this.checkout(c)),
      cmd('gitvision.graph.createBranch', (c) => this.createBranch(c)),
      cmd('gitvision.graph.createTag', (c) => this.createTag(c)),
      cmd('gitvision.graph.cherryPick', (c) => this.applyCommit(c, 'cherryPick')),
      cmd('gitvision.graph.revert', (c) => this.applyCommit(c, 'revert')),
      cmd('gitvision.graph.reset', (c) => this.reset(c)),
      cmd('gitvision.graph.compareWithHead', (c) => this.compareWithHead(c)),
      cmd('gitvision.graph.copySha', async (c) => vscode.env.clipboard.writeText(c.sha)),
    );
  }

  private async withRepo(scm: vscode.SourceControl | undefined, fn: (root: string) => Promise<unknown>): Promise<void> {
    const roots = this.repos.all().map((s) => s.root);
    let root = (scm?.rootUri && this.repos.sessionAt(scm.rootUri.fsPath)?.root) ?? this.activeRoot() ?? (roots.length === 1 ? roots[0] : undefined);
    if (!roots.length) return void vscode.window.showInformationMessage('GitVision: no git repositories open.');
    root ??= (await pick(roots.map((r) => ({ label: path.basename(r), description: r })), 'Which repository?'))?.description;
    if (root) await fn(root);
  }

  /** The branch picker: branches used lately first, then the other local ones, then remote ones with no local branch. */
  private async switchBranch(root: string): Promise<void> {
    const choice = await pick(this.branchItems(root), 'Switch to a branch');
    if (choice?.ref) await this.switchTo(root, choice.ref);
  }

  private async branchItems(root: string): Promise<BranchItem[]> {
    const [refs, recent] = await Promise.all([this.refs(root), this.pool.request('repo.recentBranches', { root }, { affinity: root }).catch(() => [])]);
    return branchItems(refs, recent);
  }

  /** Switches at once: git refuses if uncommitted changes would be lost, and then stashing them is offered. */
  async switchTo(root: string, ref: { name: string; kind: 'branch' | 'remote' }): Promise<void> {
    let target = ref;
    if (ref.kind === 'remote') {
      // The local branch may exist already: switch to it rather than fail to create it.
      const local = localName(ref.name);
      if ((await this.refs(root)).refs.some((r) => r.kind === 'branch' && r.name === local)) target = { name: local, kind: 'branch' };
    }
    const op: RepoWriteOp = target.kind === 'branch' ? { kind: 'checkout', branch: target.name } : { kind: 'checkoutRemote', remote: target.name };
    await this.switchWith(root, op, target.kind === 'branch' ? target.name : localName(target.name));
  }

  private async switchWith(root: string, op: RepoWriteOp, to: string): Promise<boolean> {
    if (await this.write(root, op, ['would-overwrite'])) return true;
    if (this.lastWrite?.code !== 'would-overwrite') return false;
    const ok = await confirm(
      `Stash your changes and switch to ${to}?`,
      'Your uncommitted changes conflict with that branch. They are saved in a stash, untracked files included, and you can bring them back from the graph’s changes panel.',
      'Stash and Switch',
    );
    return ok && (await this.write(root, { kind: 'stashPush', message: `Before switching to ${to}` })) && (await this.write(root, op));
  }

  /** Stage and unstage run at once (each undoes the other); discarding cannot be undone, so it asks. */
  async changeFiles({ root, action, paths }: { root: string; action: 'stage' | 'unstage' | 'discard'; paths: string[] }): Promise<void> {
    if (!paths.length) return;
    if (action === 'discard') {
      const what = paths.length === 1 ? path.basename(paths[0]!) : `${paths.length} files`;
      if (!(await confirm(`Discard your unstaged changes to ${what}?`, 'This cannot be undone. Staged changes are kept.', 'Discard Changes'))) return;
    }
    await this.write(root, { kind: action, paths });
  }

  async stash(a: { root: string } & ({ action: 'push'; message?: string } | { action: 'apply' | 'pop' | 'drop'; index: number; sha: string })): Promise<void> {
    if (a.action === 'push') {
      if (!(await this.write(a.root, { kind: 'stashPush', message: a.message }))) return;
      const nothing = this.lastWrite?.output?.startsWith('No local changes');
      vscode.window.setStatusBarMessage(nothing ? 'There are no changes to stash' : '$(archive) Changes stashed', 3000);
      return;
    }
    const { root, action, index, sha } = a;
    if (action === 'drop' && !(await confirm(`Drop stash ${index + 1}?`, 'The changes saved in it are deleted. This cannot be undone.', 'Drop Stash'))) return;
    await this.write(root, { kind: action === 'apply' ? 'stashApply' : action === 'pop' ? 'stashPop' : 'stashDrop', index, sha });
  }

  /** The graph's row buttons: the same flows as the context menu. */
  async commitAction(action: 'checkout' | 'cherryPick' | 'revert', c: CommitMenuContext): Promise<void> {
    await (action === 'checkout' ? this.checkout(c) : this.applyCommit(c, action));
  }

  private async checkout(c: CommitMenuContext): Promise<void> {
    const refs = await this.refs(c.root);
    const branches = refs.refs.filter((r) => r.sha === c.sha && r.kind === 'branch' && r.name !== refs.head.branch);
    const detached = { label: `Detached HEAD at ${short(c.sha)}`, description: 'Look around without moving a branch' };
    let choice: vscode.QuickPickItem | undefined = detached;
    if (branches.length) {
      choice = await pick([...branches.map((b) => ({ label: b.name, description: 'Switch to this branch' })), detached], `Check out ${short(c.sha)}`);
      if (!choice) return;
    }
    if (choice === detached) {
      const ok = await confirm(
        `Check out ${short(c.sha)} with a detached HEAD?`,
        `${quote(c.subject)}\n\nNew commits will not be on any branch until you create one.`,
        'Check Out',
      );
      if (ok) await this.switchWith(c.root, { kind: 'checkoutDetached', sha: c.sha }, short(c.sha));
    } else {
      await this.switchWith(c.root, { kind: 'checkout', branch: choice.label }, choice.label);
    }
  }

  private async createBranch(c: CommitMenuContext): Promise<void> {
    const name = await input(`Name of the new branch at ${short(c.sha)}`, { validate: nameProblem });
    if (!name) return;
    const how = await pick([{ label: 'Create and Switch' }, { label: 'Create' }], `Create branch ${name}`);
    if (how) await this.write(c.root, { kind: 'branch', name, sha: c.sha, checkout: how.label === 'Create and Switch' });
  }

  private async createTag(c: CommitMenuContext): Promise<void> {
    const name = await input(`Name of the new tag at ${short(c.sha)}`, { validate: nameProblem });
    if (!name) return;
    const message = await input(`Message for tag ${name} (leave empty for a lightweight tag)`);
    if (message === undefined) return;
    await this.write(c.root, { kind: 'tag', name, sha: c.sha, message: message || undefined });
  }

  private async applyCommit(c: CommitMenuContext, kind: 'cherryPick' | 'revert'): Promise<void> {
    const verb = kind === 'cherryPick' ? 'Cherry-pick' : 'Revert';
    let mainline: number | undefined;
    if (c.parents > 1) {
      // A merge is applied relative to one parent: the line it was merged into is almost always parent 1.
      const items = Array.from({ length: c.parents }, (_, i) => ({ label: `Parent ${i + 1}`, description: i === 0 ? 'the branch merged into (usual)' : 'a merged branch' }));
      const p = await pick(items, `${verb} merge ${short(c.sha)} relative to which parent?`);
      if (!p) return;
      mainline = items.indexOf(p) + 1;
    }
    const refs = await this.refs(c.root);
    const onto = refs.head.branch ?? `detached HEAD (${short(refs.head.sha ?? '')})`;
    const detail =
      kind === 'cherryPick'
        ? `Applies ${quote(c.subject)} as a new commit on ${onto}.`
        : `Adds a commit on ${onto} that undoes ${quote(c.subject)}.`;
    if (await confirm(`${verb} ${short(c.sha)} onto ${onto}?`, detail, verb)) {
      await this.write(c.root, { kind, sha: c.sha, mainline });
    }
  }

  private async reset(c: CommitMenuContext): Promise<void> {
    const refs = await this.refs(c.root);
    const branch = refs.head.branch ?? 'HEAD';
    const modes = [
      { label: 'Soft', mode: 'soft' as const, description: 'Keep all changes, staged' },
      { label: 'Mixed', mode: 'mixed' as const, description: 'Keep all changes, unstaged' },
      { label: 'Hard', mode: 'hard' as const, description: 'Discard all changes and uncommitted work' },
    ];
    const m = await pick(modes, `Reset ${branch} to ${short(c.sha)}`);
    if (!m) return;
    const detail =
      m.mode === 'hard'
        ? `Moves ${branch} to ${quote(c.subject)} and DISCARDS every uncommitted change in the working tree. This cannot be undone.`
        : `Moves ${branch} to ${quote(c.subject)}. Commits after it stay reachable only through the reflog. Your files are kept.`;
    if (await confirm(`${m.label} reset ${branch} to ${short(c.sha)}?`, detail, m.mode === 'hard' ? 'Discard Changes and Reset' : 'Reset')) {
      await this.write(c.root, { kind: 'reset', sha: c.sha, mode: m.mode });
    }
  }

  private async compareWithHead(c: CommitMenuContext): Promise<void> {
    const api = this.gitApi();
    if (!api) return void vscode.window.showWarningMessage('GitVision needs the built-in Git extension to compare commits.');
    const head = (await this.refs(c.root)).head.sha;
    if (!head) return;
    const files = await this.pool.request('commit.compare', { root: c.root, from: c.sha, to: head }, { affinity: c.root });
    if (!files.length) return void vscode.window.showInformationMessage(`${short(c.sha)} and HEAD have the same files.`);
    const resources = files.map((f) => [
      vscode.Uri.file(path.join(c.root, f.path)),
      f.status === 'A' ? undefined : gitUri(api, c.root, f.oldPath ?? f.path, c.sha),
      f.status === 'D' ? undefined : gitUri(api, c.root, f.path, head),
    ]);
    await vscode.commands.executeCommand('vscode.changes', `${short(c.sha)} ↔ HEAD`, resources);
  }

  /** A commit's changes against its first parent, in the multi-file diff editor (Enter in the graph). */
  async openCommit(root: string, sha: string): Promise<void> {
    const api = this.gitApi();
    if (!api) return void vscode.window.showWarningMessage('GitVision needs the built-in Git extension to open changes.');
    const d = await this.pool.request('commit.details', { root, sha }, { affinity: root });
    const parent = d.parents[0];
    const resources = d.files.map((f) => [
      vscode.Uri.file(path.join(root, f.path)),
      f.status === 'A' || !parent ? undefined : gitUri(api, root, f.oldPath ?? f.path, parent),
      f.status === 'D' ? undefined : gitUri(api, root, f.path, sha),
    ]);
    const subject = d.message.split('\n')[0] ?? '';
    await vscode.commands.executeCommand('vscode.changes', `${short(sha)} ${subject.length > 50 ? `${subject.slice(0, 49)}…` : subject}`, resources);
  }

  /** Drag a branch onto another: merge it into that branch, or rebase it onto that branch. */
  async dropBranch(d: BranchDrop): Promise<void> {
    if (d.source.name === d.target.name) return;
    const refs = await this.refs(d.root);
    const items: (vscode.QuickPickItem & { op: 'merge' | 'rebase' })[] = [];
    if (d.target.kind === 'branch') items.push({ label: `Merge ${d.source.name} into ${d.target.name}`, op: 'merge' });
    if (d.source.kind === 'branch') items.push({ label: `Rebase ${d.source.name} onto ${d.target.name}`, op: 'rebase' });
    const choice = await pick(items, `${d.source.name} → ${d.target.name}`);
    if (!choice) return;
    if (choice.op === 'merge') {
      const switching = refs.head.branch !== d.target.name;
      const detail = `${switching ? `Switches to ${d.target.name}, then merges` : 'Merges'} ${d.source.name} into it (fast-forward when possible).`;
      if (!(await confirm(`${choice.label}?`, detail, 'Merge'))) return;
      if (switching && !(await this.switchWith(d.root, { kind: 'checkout', branch: d.target.name }, d.target.name))) return;
      await this.write(d.root, { kind: 'merge', branch: d.source.name });
    } else {
      const detail = `Switches to ${d.source.name} and replays its commits on top of ${d.target.name}. The rebased commits get new ids.`;
      if (await confirm(`${choice.label}?`, detail, 'Rebase')) {
        await this.write(d.root, { kind: 'rebase', upstream: d.target.name, branch: d.source.name });
      }
    }
  }

  /** Shallow clone: fetch FETCH_MORE more commits of history. Adds history, never removes any: no confirm. */
  async fetchMore(root: string): Promise<void> {
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'GitVision: fetching more history' }, () =>
      this.write(root, { kind: 'deepen', by: FETCH_MORE }),
    );
  }

  private refs(root: string): Promise<RepoRefs> {
    return this.pool.request('repo.refs', { root }, { affinity: root });
  }

  /** Sends one op; reports failures and conflicts, except codes the caller handles; resyncs the graph. Resolves true on success. */
  private async write(root: string, op: RepoWriteOp, handled: string[] = []): Promise<boolean> {
    this.lastWrite = { op };
    try {
      this.lastWrite.output = (await this.pool.request('repo.write', { root, op }, { affinity: root })).output;
      return true;
    } catch (e) {
      const code = e instanceof RpcError ? e.code : undefined;
      this.lastWrite = { op, error: (e as Error).message, code };
      if (code && handled.includes(code)) return false;
      if (code === 'conflict') {
        const open = 'Open Source Control';
        const what = op.kind === 'deepen' ? 'Fetch' : op.kind === 'cherryPick' ? 'Cherry-pick' : op.kind === 'revert' ? 'Revert' : op.kind === 'rebase' ? 'Rebase' : op.kind === 'stashApply' || op.kind === 'stashPop' ? 'Applying the stash (it is kept)' : 'Merge';
        // Not awaited: the notification stays until clicked, and the command must not wait for it.
        void vscode.window.showWarningMessage(`${what} stopped with conflicts. Resolve them, then continue.`, open).then((c) => {
          if (c === open) void vscode.commands.executeCommand('workbench.view.scm');
        });
      } else {
        void vscode.window.showErrorMessage(`Git: ${(e as Error).message}`);
      }
      return false;
    } finally {
      const session = this.repos.sessionAt(root);
      void session?.checkHead();
      session?.poke();
      this._onDidWrite.fire(root);
    }
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}

type BranchItem = vscode.QuickPickItem & { ref?: { name: string; kind: 'branch' | 'remote' } };

/** `origin/feature/x` → `feature/x`: the name git gives the local branch. */
const localName = (remote: string) => remote.slice(remote.indexOf('/') + 1);

function branchItems({ head, refs }: RepoRefs, recent: string[]): BranchItem[] {
  const local = refs.filter((r) => r.kind === 'branch' && r.name !== head.branch).map((r) => r.name);
  const lately = recent.filter((n) => local.includes(n)).slice(0, 5);
  const known = new Set([...local, head.branch]);
  const group = (label: string, icon: string, kind: 'branch' | 'remote', names: string[]): BranchItem[] =>
    names.length ? [{ label, kind: vscode.QuickPickItemKind.Separator }, ...names.map((name) => ({ label: name, iconPath: new vscode.ThemeIcon(icon), ref: { name, kind } }))] : [];
  return [
    ...group('Recent', 'history', 'branch', lately),
    ...group('Branches', 'git-branch', 'branch', local.filter((n) => !lately.includes(n))),
    ...group('Remote branches', 'cloud', 'remote', refs.filter((r) => r.kind === 'remote' && !known.has(localName(r.name))).map((r) => r.name)),
  ];
}

/** Quick client-side check; the engine validates with git check-ref-format before running anything. */
function nameProblem(v: string): string | undefined {
  if (!v.trim()) return 'Enter a name';
  if (/\s/.test(v)) return 'Names cannot contain spaces';
  if (v.startsWith('-')) return 'Names cannot start with "-"';
  return undefined;
}
