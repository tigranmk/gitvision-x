/**
 * Blame state per open document. Blame is requested as soon as a document becomes visible (D10);
 * entries stream in while git runs (D11a), so recently changed lines are known long before the
 * oldest ones. The buffer → blob line map is computed per document version in the worker.
 */
import * as vscode from 'vscode';
import type { BlameProgress, BlameResult } from '@gvx/protocol';
import type { WorkerPool } from '@gvx/git-engine';
import type { RepoRegistry } from '../repoRegistry';
import type { RepoSession } from '../repoSession';
import { UNKNOWN_LINE, type BlameView } from './format';
import { retryDelay } from './retry';

export type BlameFailure = { failed: true; code: string; message: string };
export type BlameOutcome = BlameResult | BlameFailure;

/** Expected outcomes that are not worth a log line. */
const QUIET_FAILURES = ['not-tracked', 'binary', 'too-large', 'cancelled'];

export const isFailure = <T extends object>(b: T | BlameFailure | undefined): b is BlameFailure => !!b && 'failed' in b;

/** Entries received so far while git blame runs. */
class PartialBlame {
  commits: BlameProgress['commits'] = [];
  files: string[] = [];
  lineCommit: Uint32Array;
  lineOrig: Uint32Array;
  lineFile: Uint32Array;

  constructor(capacity: number) {
    this.lineCommit = new Uint32Array(capacity).fill(UNKNOWN_LINE);
    this.lineOrig = new Uint32Array(capacity);
    this.lineFile = new Uint32Array(capacity);
  }

  add(p: BlameProgress): void {
    this.commits.push(...p.commits);
    this.files.push(...p.files);
    for (let i = 0; i < p.ranges.length; i += 5) {
      const [final0, count, commit, orig, file] = [p.ranges[i]!, p.ranges[i + 1]!, p.ranges[i + 2]!, p.ranges[i + 3]!, p.ranges[i + 4]!];
      this.grow(final0 + count);
      for (let k = 0; k < count; k++) {
        this.lineCommit[final0 + k] = commit;
        this.lineOrig[final0 + k] = orig + k;
        this.lineFile[final0 + k] = file;
      }
    }
  }

  private grow(n: number): void {
    if (n <= this.lineCommit.length) return;
    const cap = Math.max(n, this.lineCommit.length * 2);
    const extend = (a: Uint32Array, fill: number) => {
      const b = new Uint32Array(cap).fill(fill);
      b.set(a);
      return b;
    };
    this.lineCommit = extend(this.lineCommit, UNKNOWN_LINE);
    this.lineOrig = extend(this.lineOrig, 0);
    this.lineFile = extend(this.lineFile, 0);
  }
}

export interface FileBlame {
  readonly key: string;
  readonly session: RepoSession;
  readonly path: string;
  readonly document: vscode.TextDocument;
  readonly controller: AbortController;
  readonly promise: Promise<BlameOutcome>;
  /** Set once the promise settles, for the synchronous path. */
  outcome?: BlameOutcome;
  partial?: PartialBlame;
  blobSha?: string;
  /** The HEAD whose history the blame was last checked against (see validate). */
  validFor?: string;
  /** Prefetch start → blame complete (ms). */
  coldMs?: number;
  /** Consecutive failed attempts, this one included once it failed. */
  failures: number;
  /** performance.now() after which a failed outcome is blamed again; unset = never. */
  retryAt?: number;
  map?: { version: number; value: Int32Array | null };
  pendingMap?: { version: number; promise: Promise<Int32Array | null> };
}

export class BlameStore implements vscode.Disposable {
  private readonly files = new Map<string, FileBlame>();
  /** Files the user asked to blame despite the size limit; kept forced when an invalidation re-blames them. */
  private readonly forced = new Set<string>();
  private readonly _onDidLoad = new vscode.EventEmitter<FileBlame>();
  private readonly _onDidProgress = new vscode.EventEmitter<FileBlame>();
  /** A file's blame finished loading (or failed). */
  readonly onDidLoad = this._onDidLoad.event;
  /** More entries of a running blame arrived. */
  readonly onDidProgress = this._onDidProgress.event;

  constructor(
    private readonly pool: WorkerPool,
    private readonly repos: RepoRegistry,
    private readonly storageDir: string,
    private readonly log: vscode.LogOutputChannel,
  ) {}

  /**
   * Existing state, or starts the blame now. `force` re-runs a file refused as too large;
   * `refresh` replaces whatever is there (e.g. a stale disk-cache result). A failure that may be
   * temporary (see retry.ts) is blamed again once its delay has passed.
   */
  ensure(doc: vscode.TextDocument, opts: { force?: boolean; refresh?: boolean } = {}): FileBlame | undefined {
    const key = doc.uri.toString();
    if (opts.force) this.forced.add(key);
    opts = { ...opts, force: opts.force || this.forced.has(key) };
    const existing = this.files.get(key);
    const failure = isFailure(existing?.outcome) ? existing.outcome : undefined;
    const retryTooLarge = opts.force && failure?.code === 'too-large';
    const retryDue = !!failure && performance.now() >= (existing?.retryAt ?? Infinity);
    if (existing && !retryTooLarge && !retryDue && !opts.refresh) return existing;
    const file = this.repos.fileOf(doc.uri);
    if (!file) return undefined;
    existing?.controller.abort();

    const controller = new AbortController();
    const started = performance.now();
    const root = file.session.root;
    const entry: FileBlame = {
      key,
      session: file.session,
      path: file.path,
      document: doc,
      controller,
      failures: failure ? (existing?.failures ?? 0) : 0,
      promise: this.pool
        .request(
          'blame.file',
          { root, path: file.path, force: opts.force, storageDir: this.storageDir, noDiskCache: opts.refresh },
          {
            affinity: root,
            signal: controller.signal,
            onPartial: (p) => {
              if (this.files.get(key) !== entry) return;
              if (!entry.partial) this.log.trace(`blame ${file.path}: first entries after ${(performance.now() - started).toFixed(0)} ms`);
              (entry.partial ??= new PartialBlame(doc.lineCount + 16)).add(p);
              if (p.blobSha) entry.blobSha = p.blobSha;
              this._onDidProgress.fire(entry);
            },
          },
        )
        .then(
          (b): BlameOutcome => b,
          (e: { code?: string; message?: string }): BlameOutcome => ({ failed: true, code: e.code ?? 'error', message: e.message ?? String(e) }),
        ),
    };
    void entry.promise.then((outcome) => {
      if (this.files.get(key) !== entry) return; // superseded
      entry.outcome = outcome;
      entry.partial = undefined;
      entry.coldMs = performance.now() - started;
      if (isFailure(outcome)) {
        entry.failures++;
        const delay = retryDelay(outcome.code, entry.failures);
        if (delay !== null) entry.retryAt = performance.now() + delay;
        if (!QUIET_FAILURES.includes(outcome.code)) {
          this.log.warn(`blame ${file.path}: ${outcome.message}${delay === null ? '' : `; retrying after ${delay / 1000} s`}`);
        }
      } else {
        entry.blobSha = outcome.blobSha ?? undefined;
        this.log.trace(`blame ${file.path}: ${entry.coldMs.toFixed(0)} ms (${outcome.source})`);
        if (outcome.source !== 'git') void this.validate(entry);
      }
      this._onDidLoad.fire(entry);
    });
    this.log.trace(`blame ${file.path}: requested${entry.failures ? ` (retry ${entry.failures})` : ''}`);
    this.files.set(key, entry);
    return entry;
  }

  get(doc: vscode.TextDocument): FileBlame | undefined {
    return this.files.get(doc.uri.toString());
  }

  /** The final result, the streamed part so far, a failure, or undefined before anything arrived. */
  view(entry: FileBlame): BlameView | BlameFailure | undefined {
    const o = entry.outcome;
    if (isFailure(o)) return o;
    if (o) return { ...o, complete: true };
    return entry.partial && { ...entry.partial, complete: false };
  }

  /** The line map for the document's current version: sync when cached, else a worker round trip. */
  mapFor(entry: FileBlame, doc: vscode.TextDocument): Int32Array | null | Promise<Int32Array | null> {
    const { version } = doc;
    if (entry.map?.version === version) return entry.map.value;
    if (entry.pendingMap?.version === version) return entry.pendingMap.promise;
    if (!entry.blobSha) return null;
    const root = entry.session.root;
    const promise = this.pool
      .request('blame.remap', { root, blobSha: entry.blobSha, text: doc.getText() }, { affinity: root, signal: entry.controller.signal })
      .then(({ map }) => {
        if (!entry.map || entry.map.version < version) entry.map = { version, value: map };
        return map;
      })
      .finally(() => {
        if (entry.pendingMap?.promise === promise) entry.pendingMap = undefined;
      });
    entry.pendingMap = { version, promise };
    return promise;
  }

  /**
   * Cached and kept blame is keyed by (path, blob), not by history. After a rebase or amend, or when another
   * branch got the same content by its own commits, it may cite commits HEAD's history does not have: then
   * blame again from git.
   */
  private async validate(entry: FileBlame): Promise<void> {
    await entry.session.whenIndexed;
    const outcome = entry.outcome;
    const from = entry.session.head?.sha;
    if (!from || entry.validFor === from || !outcome || isFailure(outcome)) return;
    const shas = [...new Set(outcome.commits.filter((c) => !c.uncommitted).map((c) => c.sha))];
    const root = entry.session.root;
    const known = await this.pool.request('index.contains', { root, shas, from }, { affinity: root }).catch(() => null);
    // null: HEAD is not indexed yet. The sync that indexes it validates again.
    if (!known || this.files.get(entry.key) !== entry || entry.session.head?.sha !== from) return;
    if (known.every(Boolean)) {
      entry.validFor = from;
      return;
    }
    this.log.info(`blame ${entry.path}: cached result cites commits that are not in HEAD's history; blaming again`);
    this.ensure(entry.document, { refresh: true });
  }

  /** The index caught up with HEAD: check the blame of the repo's open files against its history. */
  validateRepo(root: string): void {
    for (const f of [...this.files.values()]) if (f.session.root === root) void this.validate(f);
  }

  /**
   * HEAD moved to `commit`. Files with the same content there keep their blame, so switching branches costs
   * nothing for them; the others are dropped, to be blamed again when shown.
   */
  async headMoved(root: string, commit: string | null): Promise<void> {
    const open = [...this.files.values()].filter((f) => f.session.root === root);
    if (!open.length) return;
    const at = commit && (await this.pool.request('blame.blobs', { root, commit, paths: open.map((f) => f.path) }, { affinity: root }).catch(() => null));
    open.forEach((f, i) => {
      if (this.files.get(f.key) !== f) return;
      const o = f.outcome;
      const kept = !!at && (isFailure(o) ? o.code === 'not-tracked' && at.blobs[i] === null : !!o && o.blobSha === at.blobs[i] && o.ignoreRevs === at.ignoreRevs);
      // Asked for after HEAD moved (a file opened just now): it is already the new blame.
      if (kept || (!isFailure(o) && o?.rev === commit)) return;
      f.controller.abort();
      this.files.delete(f.key);
    });
  }

  forget(doc: vscode.TextDocument): void {
    const key = doc.uri.toString();
    this.files.get(key)?.controller.abort();
    this.files.delete(key);
    this.forced.delete(key);
  }

  /**
   * Waits until the document's blame has settled and its line map for the current version is known.
   * Resolves false when there is nothing to wait for (not in a repo, blame failed, or superseded).
   */
  async ready(doc: vscode.TextDocument): Promise<boolean> {
    const entry = this.ensure(doc);
    if (!entry) return false;
    const outcome = await entry.promise;
    if (isFailure(outcome) || this.files.get(entry.key) !== entry) return false;
    await Promise.resolve(this.mapFor(entry, doc)).catch(() => {});
    return true;
  }

  /** Drops every blame of the repo: its history changed under the same HEAD (a shallow clone got deeper). */
  invalidateRepo(root: string): void {
    for (const [key, f] of this.files) {
      if (f.session.root === root) {
        f.controller.abort();
        this.files.delete(key);
      }
    }
  }

  dispose(): void {
    for (const f of this.files.values()) f.controller.abort();
    this.files.clear();
    this._onDidLoad.dispose();
    this._onDidProgress.dispose();
  }
}
