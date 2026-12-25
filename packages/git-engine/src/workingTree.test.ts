import { afterEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import * as path from 'node:path';
import { makeRepo, type TestRepo } from '../../../test/unit/helpers/gitRepo';
import { Git } from './git';
import { repoWrite } from './repoWrite';
import { parseStatus, workingTree } from './workingTree';

const git = new Git('git');
let repo: TestRepo;
afterEach(() => repo?.cleanup());
const tree = () => workingTree(git, repo.dir);
const write = (op: Parameters<typeof repoWrite>[2]) => repoWrite(git, repo.dir, op);

describe('working tree', () => {
  it('lists staged, unstaged, renamed, deleted and untracked files', async () => {
    repo = makeRepo();
    repo.commit('a', { 'both.txt': '1\n', 'old name.txt': 'content\nmore\n', 'gone.txt': 'x\n', 'dir/edit.txt': '1\n' });
    repo.write('both.txt', '2\n');
    repo.git('add', 'both.txt');
    repo.write('both.txt', '3\n');
    repo.git('mv', 'old name.txt', 'new name.txt');
    rmSync(path.join(repo.dir, 'gone.txt'));
    repo.write('dir/edit.txt', '2\n');
    repo.write('untracked.txt', '');
    const t = await tree();
    expect(t.staged).toEqual([{ path: 'both.txt', status: 'M' }, { path: 'new name.txt', oldPath: 'old name.txt', status: 'R' }]);
    expect(t.unstaged).toEqual([
      { path: 'both.txt', status: 'M' },
      { path: 'dir/edit.txt', status: 'M' },
      { path: 'gone.txt', status: 'D' },
      { path: 'untracked.txt', status: '?' },
    ]);
    expect(t).toMatchObject({ stagedTotal: 2, unstagedTotal: 4, stashes: [] });
  });

  it('works before the first commit, and lists unmerged files apart from staged ones', async () => {
    repo = makeRepo();
    repo.write('f.txt', '1\n');
    await write({ kind: 'stage', paths: ['f.txt'] });
    expect((await tree()).staged).toEqual([{ path: 'f.txt', status: 'A' }]);
    await write({ kind: 'unstage', paths: ['f.txt'] });
    expect(await tree()).toMatchObject({ staged: [], unstaged: [{ path: 'f.txt', status: '?' }] });
    expect(parseStatus('u UU N... 100644 100644 100644 100644 a b c x y.txt\0')).toEqual({ staged: [], unstaged: [{ path: 'x y.txt', status: 'U' }] });
  });

  it('stages, unstages and discards exactly the paths given', async () => {
    repo = makeRepo();
    repo.commit('a', { 'a.txt': '1\n', 'b.txt': '1\n', '[ab].txt': '1\n', '-x.txt': '1\n' });
    for (const f of ['a.txt', 'b.txt', '[ab].txt', '-x.txt']) repo.write(f, '2\n');
    await write({ kind: 'stage', paths: ['[ab].txt', '-x.txt'] }); // a name, not a pattern or an option
    expect((await tree()).staged.map((f) => f.path)).toEqual(['-x.txt', '[ab].txt']);
    await write({ kind: 'unstage', paths: ['-x.txt'] });
    expect((await tree()).staged.map((f) => f.path)).toEqual(['[ab].txt']);
    await write({ kind: 'discard', paths: ['a.txt'] });
    expect((await tree()).unstaged.map((f) => f.path)).toEqual(['-x.txt', 'b.txt']);
    await expect(write({ kind: 'discard', paths: [] })).rejects.toMatchObject({ code: 'invalid' });
  });

  it('unstages a rename whole', async () => {
    repo = makeRepo();
    repo.commit('a', { 'old.txt': 'content\nmore\n' });
    repo.git('mv', 'old.txt', 'new.txt');
    await write({ kind: 'unstage', paths: ['new.txt', 'old.txt'] });
    expect((await tree()).staged).toEqual([]);
  });

  it('stashes everything, and refuses to touch a stash that is no longer at its place', async () => {
    repo = makeRepo();
    repo.commit('a', { 'a.txt': '1\n' });
    repo.write('a.txt', '2\n');
    repo.write('new.txt', 'n\n');
    await write({ kind: 'stashPush', message: 'mine' });
    let t = await tree();
    expect(t).toMatchObject({ staged: [], unstaged: [], stashes: [{ index: 0, message: 'On main: mine' }] });
    const mine = t.stashes[0]!;
    repo.write('a.txt', '3\n');
    await write({ kind: 'stashPush' });
    await expect(write({ kind: 'stashDrop', index: 0, sha: mine.sha })).rejects.toMatchObject({ code: 'invalid' });
    t = await tree();
    expect(t.stashes).toHaveLength(2);
    await write({ kind: 'stashDrop', index: 0, sha: t.stashes[0]!.sha });
    await write({ kind: 'stashPop', index: 0, sha: mine.sha });
    expect(await tree()).toMatchObject({ unstaged: [{ path: 'a.txt' }, { path: 'new.txt' }], stashes: [] });
  });

  it('reports a stash that conflicts, and keeps it', async () => {
    repo = makeRepo();
    repo.commit('a', { 'a.txt': '1\n' });
    repo.write('a.txt', 'stashed\n');
    await write({ kind: 'stashPush' });
    repo.commit('b', { 'a.txt': 'committed\n' });
    const { stashes } = await tree();
    await expect(write({ kind: 'stashPop', index: 0, sha: stashes[0]!.sha })).rejects.toMatchObject({ code: 'conflict' });
    expect((await tree()).stashes).toHaveLength(1);
  });
});

describe('switching', () => {
  it('refuses a switch that would lose changes with its own code, and creates tracking branches', async () => {
    repo = makeRepo();
    repo.commit('a', { 'a.txt': '1\n' });
    repo.git('checkout', '-q', '-b', 'topic');
    const b = repo.commit('b', { 'a.txt': '2\n', 'only-there.txt': 'x\n' });
    repo.git('checkout', '-q', 'main');
    repo.write('a.txt', 'dirty\n');
    await expect(write({ kind: 'checkout', branch: 'topic' })).rejects.toMatchObject({ code: 'would-overwrite' });
    repo.git('checkout', '-q', '--', 'a.txt');
    repo.write('only-there.txt', 'untracked\n');
    await expect(write({ kind: 'checkout', branch: 'topic' })).rejects.toMatchObject({ code: 'would-overwrite' });
    await write({ kind: 'stashPush' });
    await write({ kind: 'checkout', branch: 'topic' });

    repo.git('remote', 'add', 'origin', repo.dir);
    repo.git('update-ref', 'refs/remotes/origin/feat/x', b);
    await write({ kind: 'checkoutRemote', remote: 'origin/feat/x' });
    expect(repo.git('branch', '--show-current').trim()).toBe('feat/x');
    expect(repo.git('rev-parse', '--abbrev-ref', '@{upstream}').trim()).toBe('origin/feat/x');
    await expect(write({ kind: 'checkoutRemote', remote: '--force' })).rejects.toMatchObject({ code: 'invalid' });
  });
});
