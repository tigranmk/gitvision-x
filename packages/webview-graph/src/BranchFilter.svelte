<script lang="ts">
  import { tick } from 'svelte';
  import type { GraphRef } from '@gvx/protocol';
  import { choiceGroups, filterLabel, searchChoices, type Filter } from './branchFilter';

  let { value, refs, onChange }: { value: Filter; refs: GraphRef[]; onChange: (f: Filter) => void } = $props();

  let open = $state(false);
  let query = $state('');
  /** The option Enter picks. Kept by value, so a refresh that adds or removes branches doesn't move it. */
  let wanted = $state<Filter | null>(null);
  let button: HTMLButtonElement;
  let input = $state<HTMLInputElement>();
  let list = $state<HTMLDivElement>();

  const all = $derived(open ? choiceGroups(refs) : []);
  const found = $derived(searchChoices(all, query));
  const flat = $derived(found.groups.flatMap((g) => g.choices));
  const active = $derived(Math.max(0, flat.findIndex((c) => c.value === wanted)));
  const activeValue = $derived(flat[active]?.value);
  const id = (f: Filter) => `filter-${encodeURIComponent(f)}`;

  async function show() {
    query = '';
    wanted = value;
    open = true;
    await tick();
    input?.focus();
    reveal();
  }
  function close(refocus = true) {
    open = false;
    if (refocus) button.focus();
  }
  function choose(f: Filter | undefined) {
    if (!f) return;
    close();
    onChange(f);
  }
  function reveal() {
    // The first option: show its group's heading too.
    if (active === 0) list?.scrollTo(0, 0);
    else list?.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
  }
  async function move(to: number) {
    wanted = flat[Math.max(0, Math.min(flat.length - 1, to))]?.value ?? null;
    await tick();
    reveal();
  }

  function oninput() {
    void move(0);
  }
  function onkeydown(e: KeyboardEvent) {
    if (e.isComposing) return;
    if (e.key === 'ArrowDown') void move(active + 1);
    else if (e.key === 'ArrowUp') void move(active - 1);
    else if (e.key === 'PageDown') void move(active + 10);
    else if (e.key === 'PageUp') void move(active - 10);
    else if (e.key === 'Enter') choose(activeValue);
    else if (e.key === 'Escape') close();
    else return;
    e.preventDefault();
    e.stopPropagation();
  }
  function onfocusout(e: FocusEvent) {
    if (open && !(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) close(false);
  }
</script>

<div class="filter" {onfocusout}>
  <button
    class="current"
    bind:this={button}
    title={filterLabel(value)}
    aria-label="Commits shown: {filterLabel(value)}"
    aria-haspopup="listbox"
    aria-expanded={open}
    onpointerdown={(e) => {
      if (open) e.preventDefault(); // keep focus in the input, so the click closes rather than reopens
    }}
    onclick={() => (open ? close() : void show())}
    onkeydown={(e) => {
      if (e.key !== 'ArrowDown' || open) return;
      e.preventDefault();
      void show();
    }}
  ><span>{filterLabel(value)}</span><i class="codicon codicon-chevron-down"></i></button>
  {#if open}
    <div class="popup">
      <input
        bind:this={input}
        bind:value={query}
        {oninput}
        {onkeydown}
        type="text"
        role="combobox"
        placeholder="Search branches"
        aria-label="Search branches"
        aria-expanded="true"
        aria-controls="filter-options"
        aria-autocomplete="list"
        aria-activedescendant={activeValue && id(activeValue)}
        autocomplete="off"
        spellcheck="false"
      />
      <!-- Keyboard is on the input; pressing the mouse here must not take focus from it. -->
      <div class="options" id="filter-options" role="listbox" aria-label="Branches" tabindex="-1" bind:this={list} onmousedown={(e) => e.preventDefault()}>
        {#each found.groups as g (g.label)}
          <div role="group" aria-label={g.label}>
            <div class="heading" aria-hidden="true">{g.label}</div>
            {#each g.choices as c (c.value)}
              <!-- svelte-ignore a11y_click_events_have_key_events -->
              <div
                class="option"
                class:active={c.value === activeValue}
                role="option"
                tabindex="-1"
                id={id(c.value)}
                aria-selected={c.value === value}
                title={c.label}
                onpointermove={() => (wanted = c.value)}
                onclick={() => choose(c.value)}
              ><i class="codicon codicon-check"></i><span>{c.label}</span></div>
            {/each}
          </div>
        {/each}
      </div>
      <div class="note" role="status">
        {#if !flat.length}No matching branches{:else if found.total > flat.length}{found.total - flat.length} more. Type to narrow the list.{/if}
      </div>
    </div>
  {/if}
</div>

<style>
  .filter {
    position: relative;
    display: flex;
    min-width: 0;
    flex: 0 1 auto;
  }
  .current {
    display: flex;
    align-items: center;
    gap: 2px;
    min-width: 0;
    max-width: 220px;
    padding: 1px 2px 1px 6px;
    font: inherit;
    background: var(--vscode-dropdown-background, var(--gvx-surface));
    color: var(--vscode-dropdown-foreground, var(--gvx-text));
    border: 1px solid var(--vscode-dropdown-border, var(--gvx-border));
    border-radius: var(--gvx-radius);
    cursor: pointer;
  }
  .current span,
  .option span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .current:focus-visible,
  input:focus {
    outline: 1px solid var(--gvx-focus);
    outline-offset: -1px;
  }
  .popup {
    position: absolute;
    top: calc(100% + 2px);
    left: 0;
    z-index: 20;
    display: flex;
    flex-direction: column;
    width: 320px;
    max-width: calc(100vw - 2 * var(--gvx-space-2));
    max-height: min(420px, calc(100vh - 36px));
    background: var(--gvx-surface-raised);
    color: var(--gvx-text);
    border: 1px solid var(--gvx-border);
    border-radius: var(--gvx-radius);
    box-shadow: 0 2px 8px var(--vscode-widget-shadow, transparent);
  }
  input {
    flex: none;
    margin: var(--gvx-space-1);
    padding: 2px 6px;
    font: inherit;
    background: var(--vscode-input-background, var(--gvx-surface));
    color: var(--vscode-input-foreground, var(--gvx-text));
    border: 1px solid var(--vscode-input-border, var(--gvx-border));
    border-radius: var(--gvx-radius);
  }
  .options {
    min-height: 0;
    overflow-y: auto;
  }
  .heading,
  .note {
    padding: 2px var(--gvx-space-2);
    color: var(--gvx-text-muted);
    font-size: 0.92em;
  }
  .note:empty {
    display: none;
  }
  .option {
    display: flex;
    align-items: center;
    gap: var(--gvx-space-1);
    padding: 2px var(--gvx-space-2);
    cursor: pointer;
  }
  .option i {
    flex: none;
    visibility: hidden;
  }
  .option[aria-selected='true'] i {
    visibility: visible;
  }
  .option.active {
    background: var(--gvx-selection);
    color: var(--gvx-selection-text);
  }
  :global(body.vscode-high-contrast) .option.active,
  :global(body.vscode-high-contrast-light) .option.active {
    outline: 1px solid var(--gvx-contrast-border);
    outline-offset: -1px;
  }
</style>
