/**
 * One open repository: watches .git and keeps the engine's commit index in sync.
 * Watched: HEAD, index, MERGE_HEAD (worktree git dir), refs/** and packed-refs (common dir).
 * Changes are debounced 300 ms and trigger an incremental sync, never a full reload.
 * HEAD is on a faster path: a branch switch is noticed from files as it happens, without waiting for a sync.
 */
import { watch as watchDir, type FSWatcher } from 'node:fs';
import * as vscode from 'vscode';
import { isCancelled, type IndexStats, type RepoHead, type RepoInfo } from '@gvx/protocol';
import type { WorkerPool } from '@gvx/git-engine';
import { debounce } from './debounce';

export const WATCH_DEBOUNCE_MS = 300;
/** A rebase moves HEAD once per commit: react to the first move at once, then at most this often. */
const HEAD_INTERVAL_MS = 100;

export interface HeadMove {
  head: RepoHead;
  /** Null for the first HEAD read. */
  previous: RepoHead | null;
}

export class RepoSession implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly scheduleSync = debounce(() => void this.sync(), WATCH_DEBOUNCE_MS);
  private readonly lifetime = new AbortController();
  private current: Promise<IndexStats | null> | null = null;
  private queued: Promise<IndexStats | null> | null = null;
  private queuedFull = false;
  private disposed = false;
  private readonly _onDidSync = new vscode.EventEmitter<IndexStats>();
  readonly onDidSync = this._onDidSync.event;
  lastStats: IndexStats | null = null;
  private readonly _onDidMoveHead = new vscode.EventEmitter<HeadMove>();
  /** HEAD points at another commit or branch. Fires as soon as git moves it, usually before the next sync. */
  readonly onDidMoveHead = this._onDidMoveHead.event;
  /** HEAD as last read (null until the first read). */
  head: RepoHead | null = null;
  private headCheck: Promise<RepoHead | null> | null = null;
  private headTimer: ReturnType<typeof setTimeout> | undefined;
  private headCheckedAt = -Infinity;
  private headWatcher: FSWatcher | undefined;
  private markIndexed!: () => void;
  /** Resolves after the first successful sync: the engine then holds this repo's commit index. */
  readonly whenIndexed = new Promise<void>((r) => (this.markIndexed = r));

  constructor(
    readonly info: RepoInfo,
    private readonly pool: WorkerPool,
    private readonly storageDir: string,
    private readonly log: vscode.LogOutputChannel,
  ) {
    const watch = (base: string, glob: string, movesHead = false) => {
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(base), glob));
      const changed = (uri: vscode.Uri) => {
        this.scheduleSync();
        if (movesHead || uri.path.endsWith('/HEAD')) this.headMayHaveMoved();
      };
      w.onDidCreate(changed);
      w.onDidChange(changed);
      w.onDidDelete(changed);
      this.disposables.push(w);
    };
    watch(info.gitDir, '{HEAD,index,MERGE_HEAD}');
    watch(info.commonDir, 'packed-refs');
    watch(info.commonDir, 'refs/**', true);
    try {
      // VS Code batches file events; this hears about HEAD first. Only a head start: the watchers above still
      // catch the move where fs.watch fails or stays silent (some network and container mounts).
      this.headWatcher = watchDir(info.gitDir, { persistent: false }, (_event, name) => {
        if (name === 'HEAD') this.headMayHaveMoved();
      });
      this.headWatcher.on('error', () => this.headWatcher?.close());
    } catch {
      /* the watchers above do it */
    }
    this.disposables.push(this._onDidSync, this._onDidMoveHead);
    void this.checkHead();
  }

  private headMayHaveMoved(): void {
    if (this.headTimer || this.disposed) return;
    const wait = this.headCheckedAt + HEAD_INTERVAL_MS - performance.now();
    if (wait <= 0) return void this.checkHead();
    this.headTimer = setTimeout(() => {
      this.headTimer = undefined;
      void this.checkHead();
    }, wait);
  }

  /** Reads HEAD now (files only, about a millisecond), firing onDidMoveHead if it moved. */
  checkHead(): Promise<RepoHead | null> {
    this.headCheckedAt = performance.now();
    // A read already under way may have missed what this caller knows about: read once more after it.
    const p: Promise<RepoHead | null> = (this.headCheck ?? Promise.resolve(null)).then(() => this.readHead());
    this.headCheck = p;
    void p.finally(() => {
      if (this.headCheck === p) this.headCheck = null;
    });
    return p;
  }

  private async readHead(): Promise<RepoHead | null> {
    if (this.disposed) return null;
    const head = await this.pool.request('repo.head', { root: this.root }, { affinity: this.root, signal: this.lifetime.signal }).catch(() => null);
    if (!head || this.disposed) return null;
    const previous = this.head;
    this.head = head;
    if (previous?.sha === head.sha && previous.branch === head.branch) return head;
    if (previous) this.log.trace(`HEAD moved to ${head.branch ?? 'detached'} ${head.sha?.slice(0, 7) ?? '(no commits)'} (${this.root})`);
    this._onDidMoveHead.fire({ head, previous });
    // A new commit: index it now. A switch between known tips leaves the index as it is.
    if (previous && head.sha && this.lastStats && !this.lastStats.tips.includes(head.sha)) void this.sync();
    return head;
  }

  /** Something may have changed in .git: sync after the usual debounce (cheap when nothing did). */
  poke(): void {
    this.scheduleSync();
  }

  get root(): string {
    return this.info.root;
  }

  /**
   * Syncs now, or right after the sync in flight. Triggers that arrive while one is queued
   * share it, so bursts of ref changes cost at most one extra sync.
   */
  sync(full = false): Promise<IndexStats | null> {
    this.scheduleSync.cancel();
    this.queuedFull ||= full;
    if (this.queued) return this.queued;
    const p: Promise<IndexStats | null> = (this.current ?? Promise.resolve(null)).then(() => {
      this.queued = null;
      this.current = p;
      const f = this.queuedFull;
      this.queuedFull = false;
      return this.runOnce(f);
    });
    void p.finally(() => {
      if (this.current === p) this.current = null;
    });
    this.queued = p;
    return p;
  }

  private async runOnce(full: boolean): Promise<IndexStats | null> {
    if (this.disposed) return null;
    try {
      const stats = await this.pool.request(
        'index.sync',
        { root: this.root, storageDir: this.storageDir, full },
        { affinity: this.root, signal: this.lifetime.signal },
      );
      this.lastStats = stats;
      this.markIndexed();
      this.log.info(`index ${stats.mode}: ${stats.commitCount} commits in ${stats.durationMs} ms (${this.root})`);
      this._onDidSync.fire(stats);
      return stats;
    } catch (e) {
      if (!isCancelled(e)) this.log.error(`index sync failed for ${this.root}: ${(e as Error).message}`);
      return null;
    }
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.headTimer);
    this.headWatcher?.close();
    this.scheduleSync.cancel();
    this.lifetime.abort();
    for (const d of this.disposables) d.dispose();
  }
}
