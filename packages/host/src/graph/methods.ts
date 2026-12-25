/**
 * What the host serves the graph webview. No vscode import: the Playwright harness registers the same
 * handlers, so webview tests run against the real host logic.
 */
import { RpcError, type EventMap, type GraphHostEvents, type GraphHostMethods, type GraphState, type NoMethods, type RpcEndpoint } from '@gvx/protocol';
import type { WorkerPool } from '@gvx/git-engine';

export type GraphRpc = RpcEndpoint<GraphHostMethods, NoMethods, GraphHostEvents, EventMap>;

export interface GraphMethodDeps {
  pool: Pick<WorkerPool, 'request'>;
  state(): GraphState;
  /** Repo shown now; requests for any other repo are stale. */
  shown(): string | null;
  /** Repo-relative paths open in editor tabs. */
  openFiles(root: string): string[];
  writeClipboard(text: string): PromiseLike<void>;
  openDiff(args: GraphHostMethods['graph.openDiff']['params']): PromiseLike<void>;
  dropBranch(args: GraphHostMethods['graph.dropBranch']['params']): PromiseLike<void>;
  fetchMore(root: string): PromiseLike<void>;
  openCommit(root: string, sha: string): PromiseLike<void>;
  conflictFile(root: string, path: string, action: 'open' | 'keep' | 'delete' | 'ours' | 'theirs'): PromiseLike<unknown>;
  conflictRun(root: string, choice: 'continue' | 'skip' | 'abort'): PromiseLike<unknown>;
  changeFiles(args: GraphHostMethods['graph.changeFiles']['params']): PromiseLike<unknown>;
  stash(args: GraphHostMethods['graph.stash']['params']): PromiseLike<unknown>;
  openChange(args: GraphHostMethods['graph.openChange']['params']): PromiseLike<unknown>;
  switchBranch(args: GraphHostMethods['graph.switchBranch']['params']): PromiseLike<unknown>;
  commitAction(args: GraphHostMethods['graph.commitAction']['params']): PromiseLike<unknown>;
}

export function registerGraphMethods(rpc: GraphRpc, d: GraphMethodDeps): void {
  const current = (root: string) => {
    if (root !== d.shown()) throw new RpcError(`Graph moved on from ${root}`, 'stale');
    return root;
  };
  rpc.handle('graph.state', () => d.state());
  rpc.handle('graph.page', ({ root, view, start, count }, { signal }) =>
    d.pool.request('graph.page', { root: current(root), view, start, count }, { affinity: root, signal }),
  );
  rpc.handle('graph.rows', ({ root, view, shas }, { signal }) =>
    d.pool.request('graph.rows', { root: current(root), view, shas }, { affinity: root, signal }),
  );
  rpc.handle('graph.search', ({ root, view, query }, { signal }) =>
    d.pool.request('graph.search', { root: current(root), view, query }, { affinity: root, signal }),
  );
  rpc.handle('graph.refs', async ({ root, view }, { signal }) => {
    const { head, refs, worktrees, shallow } = await d.pool.request('repo.refs', { root: current(root) }, { affinity: root, signal });
    const others = worktrees.filter((w) => !w.current);
    const shas = [...new Set([...refs.map((r) => r.sha), ...others.map((w) => w.sha), ...(head.sha ? [head.sha] : [])])];
    const rows = await d.pool.request('graph.rows', { root, view, shas }, { affinity: root, signal });
    const rowOf = new Map(shas.map((sha, i) => [sha, rows[i] ?? -1]));
    return {
      head: { ...head, row: head.sha ? (rowOf.get(head.sha) ?? -1) : -1 },
      refs: refs.map((r) => ({ ...r, row: rowOf.get(r.sha) ?? -1 })),
      worktrees: others.map((w) => ({ ...w, row: rowOf.get(w.sha) ?? -1 })),
      shallow,
    };
  });
  rpc.handle('graph.details', async ({ root, sha }, { signal }) => {
    const details = await d.pool.request('commit.details', { root: current(root), sha }, { affinity: root, signal });
    const open = new Set(d.openFiles(root));
    return { ...details, files: details.files.map((f) => ({ ...f, open: open.has(f.path) })) };
  });
  rpc.handle('graph.fileDiff', ({ root, sha, path, oldPath }, { signal }) =>
    d.pool.request('commit.fileDiff', { root: current(root), sha, path, oldPath }, { affinity: root, signal }),
  );
  rpc.handle('graph.openDiff', async (args) => {
    current(args.root);
    await d.openDiff(args);
    return null;
  });
  rpc.handle('graph.dropBranch', async (args) => {
    current(args.root);
    await d.dropBranch(args);
    return null;
  });
  rpc.handle('graph.conflictFile', async ({ root, path, action }) => {
    await d.conflictFile(current(root), path, action);
    return null;
  });
  rpc.handle('graph.conflictRun', async ({ root, choice }) => {
    await d.conflictRun(current(root), choice);
    return null;
  });
  rpc.handle('graph.workingTree', ({ root }, { signal }) => d.pool.request('repo.workingTree', { root: current(root) }, { affinity: root, signal }));
  rpc.handle('graph.changeFiles', async (args) => {
    current(args.root);
    await d.changeFiles(args);
    return null;
  });
  rpc.handle('graph.stash', async (args) => {
    current(args.root);
    await d.stash(args);
    return null;
  });
  rpc.handle('graph.openChange', async (args) => {
    current(args.root);
    await d.openChange(args);
    return null;
  });
  rpc.handle('graph.switchBranch', async (args) => {
    current(args.root);
    await d.switchBranch(args);
    return null;
  });
  rpc.handle('graph.commitAction', async (args) => {
    current(args.root);
    await d.commitAction(args);
    return null;
  });
  rpc.handle('graph.openCommit', async ({ root, sha }) => {
    await d.openCommit(current(root), sha);
    return null;
  });
  rpc.handle('graph.fetchMore', async ({ root }) => {
    await d.fetchMore(current(root));
    return null;
  });
  rpc.handle('clipboard.write', async ({ text }) => {
    await d.writeClipboard(text);
    return null;
  });
}
