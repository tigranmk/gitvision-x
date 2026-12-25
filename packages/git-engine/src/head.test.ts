import { afterEach, describe, expect, it } from 'vitest';
import { rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { makeRepo, type TestRepo } from '../../../test/unit/helpers/gitRepo';
import { Git } from './git';
import { parseReflog, readHead, recentBranches } from './head';

const git = new Git('git');
let repo: TestRepo;
afterEach(() => repo?.cleanup());

describe('readHead', () => {
  it('follows branches, detached commits and unborn branches, and sees git at work', async () => {
    repo = makeRepo();
    const gitDir = path.join(repo.dir, '.git');
    const head = () => readHead(git, repo.dir, { gitDir, commonDir: gitDir });
    expect(await head()).toEqual({ sha: null, branch: 'main', busy: false });
    const a = repo.commit('a', { 'f.txt': '1\n' });
    expect(await head()).toEqual({ sha: a, branch: 'main', busy: false });
    repo.git('checkout', '-q', '-b', 'feature/x');
    repo.git('pack-refs', '--all');
    expect(await head()).toMatchObject({ sha: a, branch: 'feature/x' });
    repo.git('checkout', '-q', '--detach');
    expect(await head()).toMatchObject({ sha: a, branch: null });
    const lock = path.join(gitDir, 'index.lock');
    writeFileSync(lock, '');
    expect((await head()).busy).toBe(true);
    rmSync(lock);
  });
});

describe('recentBranches', () => {
  it('lists branches by last checkout, without the current one or detached commits', async () => {
    repo = makeRepo();
    const gitDir = path.join(repo.dir, '.git');
    expect(await recentBranches(gitDir, 'main')).toEqual([]);
    const a = repo.commit('a');
    for (const b of ['one', 'two', 'three']) repo.git('checkout', '-q', '-b', b, 'main');
    repo.git('checkout', '-q', a);
    repo.git('checkout', '-q', 'one');
    expect(await recentBranches(gitDir, 'one')).toEqual(['three', 'two', 'main']);
  });

  it('ignores other reflog entries', () => {
    expect(parseReflog('0 1 A <a@x> 1 +0000\tcommit: checkout: moving from a to b today\n1 2 A <a@x> 2 +0000\tcheckout: moving from x to y\n', 'y')).toEqual(['x']);
  });
});
