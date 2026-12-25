/**
 * Blame for one file at HEAD, as fast as git allows (D10/D11):
 * - repeat requests are answered from memory or disk with no git process at all
 *   (HEAD is read from files; path → blob and the blame config are cached);
 * - a cold request starts git once: blame, the blob lookup and the blob read run concurrently;
 * - entries stream to the caller as git finds them, so recently changed lines show first.
 */
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { AUTO_BLAME_MAX_LINES, type BlameProgress, type BlameResult, type LineHistoryEntry, type RepoInfo } from '@gvx/protocol';
import { BlameDiskCache } from './blameDiskCache';
import { BlameStreamParser, type ParsedBlame } from './blameParser';
import type { Git } from './git';
import { mapLines, splitLines } from './lineDiff';
import { LruCache } from './lru';
import { readHead, recentBranches } from './head';
import { readHeadSha, readRefSha, resolveRepo } from './repo';

const CACHE_BYTES = 64 * 1024 * 1024;
const BLOB_CACHE_BYTES = 32 * 1024 * 1024;
const PATH_BLOB_ENTRIES = 50_000;
/** git's own heuristic: a NUL in the first 8000 bytes means binary. */
const BINARY_PROBE = 8000;

interface Blob {
  bytes: Buffer;
  lines: string[] | null; // split lazily, only when a remap needs them
}

export interface BlameOptions {
  rev?: string;
  signal?: AbortSignal;
  force?: boolean;
  /** Enables the on-disk cache under <storageDir>/blame. */
  storageDir?: string;
  /** Run git even if the result is cached, in memory or on disk (the new result replaces both). */
  noDiskCache?: boolean;
  onProgress?: (p: BlameProgress) => void;
}

const FULL_SHA = /^[0-9a-f]{40}$/;

const codeError = (message: string, code: string) => Object.assign(new Error(message), { code });

export class BlameService {
  private readonly cache = new LruCache<string, ParsedBlame>(CACHE_BYTES, (b) => b.lineCommit.length * 12 + b.commits.length * 256);
  private readonly blobs = new LruCache<string, Blob>(BLOB_CACHE_BYTES, (b) => b.bytes.length * 3);
  /** `${root}\0${commit}\0${path}` → blob SHA. */
  private readonly pathBlobs = new LruCache<string, string>(PATH_BLOB_ENTRIES, () => 1);
  private readonly repos = new Map<string, Promise<RepoInfo | null>>();
  private readonly configs = new Map<string, { fingerprint: string; files: Promise<string[]> }>();
  private readonly disks = new Map<string, BlameDiskCache>();

  constructor(
    private readonly git: Git,
    private readonly trace?: (msg: string) => void,
  ) {}

  async blame(root: string, file: string, opts: BlameOptions = {}): Promise<BlameResult> {
    const { signal, force = false, storageDir, noDiskCache = false, onProgress } = opts;
    const info = await this.repo(root);
    // Pin HEAD to a commit so the cache key and the blame agree even if HEAD moves meanwhile.
    const commit =
      (opts.rev ?? 'HEAD') === 'HEAD' ? (info ? await readHeadSha(info.gitDir, info.commonDir) : null) : FULL_SHA.test(opts.rev!) ? opts.rev! : null;
    const rev = commit ?? opts.rev ?? 'HEAD';
    const ignore = await this.ignoreRevs(root, info, signal);
    if (ignore.missing) {
      // git itself refuses to blame in this state; say why instead of surfacing "fatal: could not open".
      throw codeError(`blame.ignoreRevsFile points to ${ignore.missing}, which does not exist`, 'ignore-revs-missing');
    }
    this.trace?.(`blame ${file}: at ${rev.slice(0, 12)}, config read`);
    const disk = storageDir ? this.disk(storageDir) : null;
    const pathKey = commit ? `${root}\0${commit}\0${file}` : null;
    const memKey = (blob: string) => `${root}\0${file}\0${blob}\0${ignore.hash}`;
    const result = (b: ParsedBlame, blobSha: string, source: BlameResult['source']): BlameResult => ({
      ...copy(b),
      rev,
      blobSha,
      source,
      ignoreRevs: ignore.hash,
      cacheHit: source !== 'git',
    });
    const fromCaches = async (blobSha: string): Promise<BlameResult | null> => {
      if (noDiskCache) return null;
      const hit = this.cache.get(memKey(blobSha));
      if (hit) return result(hit, blobSha, 'memory');
      const stored = disk ? await disk.read(root, file, blobSha, ignore.hash) : null;
      if (!stored) return null;
      this.cache.set(memKey(blobSha), stored);
      return result(stored, blobSha, 'disk');
    };

    let known = pathKey ? this.pathBlobs.get(pathKey) : undefined;
    if (!known && commit && disk && !noDiskCache) {
      known = (await disk.readBlobAlias(root, commit, file)) ?? undefined;
      if (known) this.pathBlobs.set(pathKey!, known);
    }
    if (known) {
      const cached = await fromCaches(known);
      if (cached) return cached;
    }

    // Cold: start blame now; resolve the blob concurrently and abort blame if it turns out cached/unsuitable.
    const ctl = new AbortController();
    const forward = () => ctl.abort();
    signal?.addEventListener('abort', forward, { once: true });
    const stream = new ProgressStream(onProgress);
    const parser = new BlameStreamParser((final0, count, commitIdx, orig, fileIdx) => stream.range(final0, count, commitIdx, orig, fileIdx));
    const run = this.git.stream(['blame', '--incremental', '--porcelain', '-w', '-C', rev, '--', file], { cwd: root, signal: ctl.signal }, (c) => {
      parser.push(c);
      stream.flush(parser);
    });
    run.catch(() => {}); // awaited below; this only silences the abort we may cause
    try {
      let blobSha = known ?? null;
      if (!blobSha) {
        blobSha = (await this.git.tryText(['rev-parse', '--verify', '-q', `${rev}:${file}`], { cwd: root, signal }))?.trim() || null;
        if (!blobSha) throw codeError(`${file} is not tracked at ${opts.rev ?? 'HEAD'}`, 'not-tracked');
        if (pathKey) this.pathBlobs.set(pathKey, blobSha);
        const cached = await fromCaches(blobSha);
        if (cached) {
          ctl.abort();
          return cached;
        }
      }
      const content = await this.blob(root, blobSha, signal);
      if (content.bytes.subarray(0, BINARY_PROBE).includes(0)) throw codeError(`${file} is binary`, 'binary');
      if (!force && countLines(content.bytes) > AUTO_BLAME_MAX_LINES) {
        throw codeError(`${file} has more than ${AUTO_BLAME_MAX_LINES} lines; blame it on demand`, 'too-large');
      }
      stream.open(blobSha, parser); // entries buffered until the checks passed are sent now
      await run;
      const parsed = parser.end();
      stream.flush(parser);
      this.cache.set(memKey(blobSha), parsed);
      if (disk) {
        void disk.write(root, file, blobSha, ignore.hash, parsed).catch(() => {});
        if (commit) void disk.writeBlobAlias(root, commit, file, blobSha).catch(() => {});
      }
      return result(parsed, blobSha, 'git');
    } catch (e) {
      ctl.abort();
      throw e;
    } finally {
      signal?.removeEventListener('abort', forward);
    }
  }

  /** The blob of each path at `commit`, from the cache or one `cat-file --batch-check` for all the others. */
  async blobsAt(root: string, commit: string, paths: string[], signal?: AbortSignal): Promise<{ blobs: (string | null)[]; ignoreRevs: string }> {
    if (!FULL_SHA.test(commit)) throw codeError(`Not a full commit id: ${commit}`, 'invalid');
    const key = (p: string) => `${root}\0${commit}\0${p}`;
    const blobs = paths.map((p) => this.pathBlobs.get(key(p)) ?? null);
    // One request per line: a path with a newline cannot be asked for, and reads as "not there".
    const missing = paths.map((_, i) => i).filter((i) => !blobs[i] && !paths[i]!.includes('\n'));
    const [out, ignore] = await Promise.all([
      missing.length
        ? this.git.text(['cat-file', '--batch-check'], { cwd: root, signal, input: missing.map((i) => `${commit}:${paths[i]!}\n`).join('') })
        : '',
      this.ignoreRevs(root, await this.repo(root), signal),
    ]);
    // Answers come in request order: "<sha> blob <size>", or "<request> missing".
    const answers = out.split('\n');
    missing.forEach((i, k) => {
      const sha = /^([0-9a-f]{40}) blob \d+$/.exec(answers[k] ?? '')?.[1];
      if (!sha) return;
      blobs[i] = sha;
      this.pathBlobs.set(key(paths[i]!), sha);
    });
    return { blobs, ignoreRevs: ignore.hash };
  }

  /**
   * Blames `paths` at the tips of the branches checked out lately. One git at a time: this is background
   * work. Files that are the same on that branch, or already cached, cost no blame.
   */
  async prefetchBranches(root: string, paths: string[], count: number, storageDir: string, signal?: AbortSignal): Promise<number> {
    const info = await this.repo(root);
    if (!info || !paths.length) return 0;
    const head = await readHead(this.git, root, info, signal);
    const tips = new Set<string>();
    for (const name of await recentBranches(info.gitDir, head.branch)) {
      if (tips.size === count) break;
      const sha = await readRefSha(info.gitDir, info.commonDir, `refs/heads/${name}`);
      if (sha && sha !== head.sha) tips.add(sha);
    }
    let blamed = 0;
    for (const tip of tips) {
      const { blobs } = await this.blobsAt(root, tip, paths, signal);
      for (const [i, file] of paths.entries()) {
        if (!blobs[i]) continue;
        const r = await this.blame(root, file, { rev: tip, storageDir, signal }).catch((e: { code?: string }) => {
          if (e.code === 'cancelled') throw e;
          return null; // binary, too large…: not worth reporting for a branch nobody switched to
        });
        if (r?.source === 'git') blamed++;
      }
    }
    return blamed;
  }

  async warm(root: string): Promise<void> {
    const info = await this.repo(root);
    await this.ignoreRevs(root, info);
  }

  /** Buffer line → blob line (-1 = changed). Null when the buffer equals the blob. */
  async remap(root: string, blobSha: string, text: string, signal?: AbortSignal): Promise<Int32Array | null> {
    const blob = await this.blob(root, blobSha, signal);
    blob.lines ??= splitLines(blob.bytes.toString('utf8'));
    const lines = splitLines(text);
    if (lines.length === blob.lines.length && lines.every((l, i) => l === blob.lines![i])) return null;
    return mapLines(blob.lines, lines);
  }

  async lineHistory(root: string, file: string, line: number, rev = 'HEAD', count = 10, signal?: AbortSignal): Promise<LineHistoryEntry[]> {
    const out = await this.git.text(
      ['log', `-L${line},${line}:${file}`, '-s', `-n${count}`, '--format=%x1e%H%x00%an%x00%ae%x00%at%x00%s', rev],
      { cwd: root, signal },
    );
    return out
      .split('\x1e')
      .filter((r) => r.trim())
      .map((r) => {
        const [sha = '', author = '', authorMail = '', time = '0', summary = ''] = r.replace(/\n[\s\S]*$/, '').split('\0');
        return { sha, author, authorMail, authorTime: Number(time), summary };
      });
  }

  private repo(root: string): Promise<RepoInfo | null> {
    let p = this.repos.get(root);
    if (!p) {
      p = resolveRepo(this.git, root).catch(() => null);
      this.repos.set(root, p);
    }
    return p;
  }

  private disk(storageDir: string): BlameDiskCache {
    let d = this.disks.get(storageDir);
    if (!d) this.disks.set(storageDir, (d = new BlameDiskCache(path.join(storageDir, 'blame'))));
    return d;
  }

  private async blob(root: string, sha: string, signal?: AbortSignal): Promise<Blob> {
    const hit = this.blobs.get(sha);
    if (hit) return hit;
    const chunks: Buffer[] = [];
    await this.git.stream(['cat-file', 'blob', sha], { cwd: root, signal }, (c) => chunks.push(c));
    const blob: Blob = { bytes: Buffer.concat(chunks), lines: null };
    this.blobs.set(sha, blob);
    return blob;
  }

  /**
   * Hash of the blame.ignoreRevsFile contents (part of every cache key). `git config` runs only when
   * a config file's mtime changed; the ignore files themselves are re-read (cheap) every time.
   * Not tracked: config pulled in through [include] directives and the system config.
   */
  private async ignoreRevs(root: string, info: RepoInfo | null, signal?: AbortSignal): Promise<{ hash: string; missing?: string }> {
    const xdg = process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config');
    const sources = [
      process.env.GIT_CONFIG_GLOBAL || path.join(homedir(), '.gitconfig'),
      path.join(xdg, 'git', 'config'),
      ...(info ? [path.join(info.commonDir, 'config'), path.join(info.gitDir, 'config.worktree')] : []),
    ];
    const fingerprint = (await Promise.all(sources.map((f) => stat(f).then((s) => `${s.mtimeMs}:${s.size}`, () => '-')))).join('|');
    let cached = this.configs.get(root);
    if (!info || !cached || cached.fingerprint !== fingerprint) {
      const files = this.git
        .tryText(['config', '--get-all', 'blame.ignoreRevsFile'], { cwd: root, signal })
        .then((out) => (out ?? '').split('\n').filter(Boolean));
      cached = { fingerprint, files };
      if (info) this.configs.set(root, cached);
      files.catch(() => this.configs.delete(root));
    }
    const files = await cached.files;
    if (!files.length) return { hash: '' };
    const h = createHash('sha1');
    for (const f of files) {
      try {
        h.update(await readFile(path.resolve(root, f)));
      } catch {
        return { hash: '', missing: f };
      }
    }
    return { hash: h.digest('hex') };
  }
}

/**
 * Batches blame entries into BlameProgress messages: one per stdout chunk. Entries are held back
 * until open() (the binary/size checks passed), so a binary file never streams garbage.
 */
class ProgressStream {
  private ranges: number[] = [];
  /** Highest commit index a completed entry referenced; later commits may still be mid-header. */
  private maxCommit = -1;
  private sentCommits = 0;
  private sentFiles = 0;
  private blobSha: string | null = null;
  private opened = false;

  constructor(private readonly emit?: (p: BlameProgress) => void) {}

  range(final0: number, count: number, commit: number, orig: number, file: number): void {
    if (!this.emit) return;
    this.ranges.push(final0, count, commit, orig, file);
    if (commit > this.maxCommit) this.maxCommit = commit;
  }

  open(blobSha: string, parser: BlameStreamParser): void {
    this.blobSha = blobSha;
    this.opened = true;
    this.flush(parser);
  }

  flush(parser: BlameStreamParser): void {
    if (!this.emit || !this.opened || !this.ranges.length) return;
    const commits: BlameProgress['commits'] = [];
    for (let i = this.sentCommits; i <= this.maxCommit; i++) commits.push({ ...parser.commitAt(i) });
    const files: string[] = [];
    for (let i = this.sentFiles; i < parser.fileCount; i++) files.push(parser.fileAt(i));
    this.sentCommits = Math.max(this.sentCommits, this.maxCommit + 1);
    this.sentFiles = parser.fileCount;
    const ranges = Uint32Array.from(this.ranges);
    this.ranges = [];
    this.emit({ blobSha: this.blobSha, commits, files, ranges });
  }
}

function countLines(b: Buffer): number {
  let n = 0;
  for (let i = b.indexOf(10); i !== -1; i = b.indexOf(10, i + 1)) n++;
  return b.length && b[b.length - 1] !== 10 ? n + 1 : n;
}

/** Results are transferred to the host, which detaches their buffers; never hand out the cached arrays. */
function copy(b: ParsedBlame): ParsedBlame {
  return {
    commits: b.commits,
    files: b.files,
    lineCommit: b.lineCommit.slice(),
    lineOrig: b.lineOrig.slice(),
    lineFile: b.lineFile.slice(),
  };
}
