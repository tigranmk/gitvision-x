<script lang="ts">
  import { relativeTime, type ChangedFile, type WorkingTree } from '@gvx/protocol';
  import type { HostRpc } from './rpc';

  let { rpc, root, tree, onClose }: { rpc: HostRpc; root: string; tree: WorkingTree; onClose: () => void } = $props();

  /** One operation at a time: git would refuse a second one while the first holds the index. */
  let busy = $state(false);
  async function run(request: () => Promise<unknown>) {
    if (busy) return;
    busy = true;
    try {
      await request();
    } catch {
      /* the host reports failures */
    } finally {
      busy = false;
    }
  }
  const change = (action: 'stage' | 'unstage' | 'discard', files: ChangedFile[]) =>
    run(() =>
      rpc.request('graph.changeFiles', {
        root,
        action,
        // A staged rename is two changes: the new path added and the old one deleted.
        paths: files.flatMap((f) => (action === 'unstage' && f.oldPath ? [f.path, f.oldPath] : [f.path])),
      }),
    );
  const open = (file: ChangedFile, staged: boolean) => void rpc.request('graph.openChange', { root, file, staged });

  /** Staging an unmerged file would mark its conflict resolved: the conflict map does that, not "Stage All". */
  const stageable = $derived(tree.unstaged.filter((f) => f.status !== 'U'));
  const now = $derived.by(() => (void tree, Math.floor(Date.now() / 1000)));

  const split = (p: string) => {
    const clean = p.replace(/\/$/, '');
    const at = clean.lastIndexOf('/');
    return { name: p.slice(at + 1), dir: at < 0 ? '' : p.slice(0, at) };
  };
  const STATUS: Record<string, string> = { A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed', C: 'Copied', T: 'Type changed', '?': 'Untracked', U: 'Conflicted' };
  const letter = (s: string) => (s === '?' ? 'U' : s === 'U' ? '!' : s);
</script>

<aside class="details working-tree" aria-label="Uncommitted changes" aria-busy={busy}>
  <header>
    <h2>Uncommitted changes</h2>
    <button class="icon" title="Close" aria-label="Close uncommitted changes" onclick={onClose}><i class="codicon codicon-close"></i></button>
  </header>

  {#if !tree.stagedTotal && !tree.unstagedTotal}
    <p class="muted">Nothing to commit: the working tree is clean.</p>
  {:else}
    <div class="actions">
      <button class="secondary" title="Save every change, untracked files included, and go back to a clean working tree" onclick={() => run(() => rpc.request('graph.stash', { root, action: 'push' }))}>
        <i class="codicon codicon-archive"></i>Stash all
      </button>
    </div>
  {/if}

  {#if tree.stagedTotal}
    <section aria-label="Staged changes">
      <h3>
        <span>Staged <span class="muted">{tree.stagedTotal}</span></span>
        <button class="icon" title="Unstage all" aria-label="Unstage all" onclick={() => change('unstage', tree.staged)}><i class="codicon codicon-remove"></i></button>
      </h3>
      <ul>{#each tree.staged as f (f.path)}{@render file(f, true)}{/each}</ul>
      {@render more(tree.stagedTotal - tree.staged.length)}
    </section>
  {/if}
  {#if tree.unstagedTotal}
    <section aria-label="Unstaged changes">
      <h3>
        <span>Changes <span class="muted">{tree.unstagedTotal}</span></span>
        {#if stageable.length}
          <button class="icon" title="Stage all" aria-label="Stage all" onclick={() => change('stage', stageable)}><i class="codicon codicon-add"></i></button>
        {/if}
      </h3>
      <ul>{#each tree.unstaged as f (f.path)}{@render file(f, false)}{/each}</ul>
      {@render more(tree.unstagedTotal - tree.unstaged.length)}
    </section>
  {/if}
  {#if tree.stashes.length}
    <section aria-label="Stashes">
      <h3><span>Stashes <span class="muted">{tree.stashes.length}</span></span></h3>
      <ul>
        {#each tree.stashes as s (s.sha)}
          {@const stash = (action: 'apply' | 'pop' | 'drop') => run(() => rpc.request('graph.stash', { root, action, index: s.index, sha: s.sha }))}
          <li>
            <span class="open" title={s.message}><span class="name">{s.message}</span> <span class="dir">{relativeTime(s.time, now)}</span></span>
            <button class="icon" title="Pop: apply it and remove it from the list" aria-label="Pop stash {s.message}" onclick={() => stash('pop')}><i class="codicon codicon-git-stash-pop"></i></button>
            <button class="icon" title="Apply, and keep it in the list" aria-label="Apply stash {s.message}" onclick={() => stash('apply')}><i class="codicon codicon-git-stash-apply"></i></button>
            <button class="icon" title="Drop…" aria-label="Drop stash {s.message}" onclick={() => stash('drop')}><i class="codicon codicon-trash"></i></button>
          </li>
        {/each}
      </ul>
    </section>
  {/if}
</aside>

{#snippet file(f: ChangedFile, staged: boolean)}
  {@const { name, dir } = split(f.path)}
  <li>
    <button class="open" title="{f.oldPath ? `${f.oldPath} → ` : ''}{f.path} ({STATUS[f.status] ?? f.status}): open the changes" onclick={() => open(f, staged)}>
      <span class="status s-{f.status === '?' ? 'A' : f.status}" aria-label={STATUS[f.status] ?? f.status}>{letter(f.status)}</span>
      <span class="name">{name}</span>
      <span class="dir">{dir}</span>
    </button>
    {#if staged}
      <button class="icon" title="Unstage" aria-label="Unstage {f.path}" onclick={() => change('unstage', [f])}><i class="codicon codicon-remove"></i></button>
    {:else if f.status !== 'U'}
      {#if f.status !== '?' && f.status !== 'A'}
        <button class="icon" title="Discard changes…" aria-label="Discard changes to {f.path}" onclick={() => change('discard', [f])}><i class="codicon codicon-discard"></i></button>
      {/if}
      <button class="icon" title="Stage" aria-label="Stage {f.path}" onclick={() => change('stage', [f])}><i class="codicon codicon-add"></i></button>
    {/if}
  </li>
{/snippet}
{#snippet more(n: number)}
  {#if n > 0}<p class="muted">…and {n} more. Use the Source Control view for all of them.</p>{/if}
{/snippet}

<style>
  .working-tree {
    overflow-y: auto;
    padding: var(--gvx-space-2) var(--gvx-space-3);
    background: var(--gvx-surface);
    border-left: 1px solid var(--gvx-border);
    box-sizing: border-box;
  }
  header,
  h3 {
    display: flex;
    align-items: center;
    gap: var(--gvx-space-2);
  }
  h2,
  h3 > span:first-child {
    flex: 1;
  }
  h2 {
    margin: 0;
    font-size: 1.1em;
    font-weight: 600;
    line-height: 1.4;
  }
  h3 {
    margin: var(--gvx-space-3) 0 var(--gvx-space-1);
    padding-right: var(--gvx-space-1);
    font-size: 1em;
    font-weight: 600;
  }
  .muted,
  .dir {
    color: var(--gvx-text-muted);
    font-weight: normal;
  }
  .actions {
    margin-top: var(--gvx-space-2);
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  li {
    display: flex;
    align-items: center;
    height: var(--gvx-row-height);
    padding-right: var(--gvx-space-1);
  }
  li:hover {
    background: var(--gvx-hover);
  }
  .open {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: var(--gvx-space-1);
    height: 100%;
    padding: 0 var(--gvx-space-1);
    text-align: left;
  }
  button {
    font: inherit;
    color: inherit;
    cursor: pointer;
    border: none;
    background: none;
    border-radius: var(--gvx-radius);
  }
  button.icon {
    flex: none;
    padding: 2px;
  }
  button.icon:hover {
    background: var(--gvx-hover);
  }
  button:focus-visible {
    outline: 1px solid var(--gvx-focus);
    outline-offset: -1px;
  }
  button.secondary {
    display: inline-flex;
    align-items: center;
    gap: var(--gvx-space-1);
    padding: 2px 8px;
    color: var(--vscode-button-secondaryForeground, var(--gvx-text));
    background: var(--vscode-button-secondaryBackground, var(--gvx-hover));
    border: 1px solid var(--vscode-button-border, transparent);
  }
  button.secondary:hover {
    background: var(--vscode-button-secondaryHoverBackground, var(--gvx-hover));
  }
  .name,
  .dir {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .name {
    flex: 0 1 auto;
  }
  .dir {
    flex: 1 1 0;
    font-size: 0.92em;
  }
  .status {
    flex: none;
    width: 1.2em;
    font-family: var(--gvx-font-mono);
    font-size: 0.92em;
    text-align: center;
    color: var(--gvx-modified);
  }
  .s-A {
    color: var(--gvx-added);
  }
  .s-D {
    color: var(--gvx-removed);
  }
  .s-U {
    color: var(--gvx-conflict);
  }
  /* Quiet until the row is pointed at or focused, as in VS Code's own lists. Never hidden where there is no pointer to hover with. */
  @media (hover: hover) {
    li > button.icon {
      opacity: 0;
    }
    li:hover > button.icon,
    li:focus-within > button.icon {
      opacity: 1;
    }
  }
</style>
