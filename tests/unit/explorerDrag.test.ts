import { describe, expect, it } from 'vitest';
import {
  computeExplorerYield,
  isValidDropDirectory,
  resolveExplorerDrop,
  type DropResolution,
  type VisibleTreeRow,
} from '../../src/app/Explorer';

function makeRect(top: number, height: number, left = 0, width = 240): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  } as DOMRect;
}

function stubRect(el: HTMLElement, rect: DOMRect): void {
  el.getBoundingClientRect = () => rect;
}

describe('isValidDropDirectory', () => {
  it('allows moving into a different directory', () => {
    expect(isValidDropDirectory({ path: '/proj/readme.md', parent: '/proj' }, '/proj/notes')).toBe(
      true,
    );
    expect(
      isValidDropDirectory({ path: '/proj/notes/todo.md', parent: '/proj/notes' }, '/proj'),
    ).toBe(true);
    expect(
      isValidDropDirectory({ path: '/proj/notes', parent: '/proj' }, '/proj/notes-archive'),
    ).toBe(true);
  });

  it('blocks drops into the same parent, self, or descendants', () => {
    expect(isValidDropDirectory({ path: '/proj/readme.md', parent: '/proj' }, '/proj')).toBe(false);
    expect(isValidDropDirectory({ path: '/proj/notes', parent: '/proj' }, '/proj/notes')).toBe(
      false,
    );
    expect(isValidDropDirectory({ path: '/proj/notes', parent: '/proj' }, '/proj/notes/sub')).toBe(
      false,
    );
    expect(isValidDropDirectory({ path: '/proj/readme.md', parent: '/proj' }, null)).toBe(false);
  });

  it('handles Windows backslash paths safely', () => {
    expect(
      isValidDropDirectory({ path: 'C:\\proj\\notes', parent: 'C:\\proj' }, 'C:\\proj\\notes\\sub'),
    ).toBe(false);
    expect(
      isValidDropDirectory({ path: 'C:\\proj\\notes', parent: 'C:\\proj' }, 'C:\\proj\\archive'),
    ).toBe(true);
  });
});

describe('computeExplorerYield', () => {
  const rows: VisibleTreeRow[] = [
    { path: '/proj', parent: '/proj', isDir: true },
    { path: '/proj/notes', parent: '/proj', isDir: true },
    { path: '/proj/notes/a.md', parent: '/proj/notes', isDir: false },
    { path: '/proj/notes/b.md', parent: '/proj/notes', isDir: false },
    { path: '/proj/readme.md', parent: '/proj', isDir: false },
  ];

  it('returns empty layout when there is no valid drop directory', () => {
    const layout = computeExplorerYield(rows, '/proj/readme.md', {
      dropDirectory: null,
      hoveredPath: null,
      hoveredEdge: null,
      expandCandidate: null,
    });
    expect(layout.yields.size).toBe(0);
    expect(layout.dropEdgePath).toBeNull();
    expect(layout.dropEdge).toBeNull();
  });

  it('splits yields before and after a hovered file row without displacing the dragged source', () => {
    const beforeLayout = computeExplorerYield(rows, '/proj/readme.md', {
      dropDirectory: '/proj/notes',
      hoveredPath: '/proj/notes/b.md',
      hoveredEdge: 'before',
      expandCandidate: null,
    });
    expect(beforeLayout.dropEdgePath).toBe('/proj/notes/b.md');
    expect(beforeLayout.dropEdge).toBe('before');
    expect(beforeLayout.yields.get('/proj')).toBe('up');
    expect(beforeLayout.yields.get('/proj/notes')).toBe('up');
    expect(beforeLayout.yields.get('/proj/notes/a.md')).toBe('up');
    expect(beforeLayout.yields.get('/proj/notes/b.md')).toBe('down');
    expect(beforeLayout.yields.has('/proj/readme.md')).toBe(false);

    const afterLayout = computeExplorerYield(rows, '/proj/readme.md', {
      dropDirectory: '/proj/notes',
      hoveredPath: '/proj/notes/a.md',
      hoveredEdge: 'after',
      expandCandidate: null,
    });
    expect(afterLayout.dropEdgePath).toBe('/proj/notes/a.md');
    expect(afterLayout.dropEdge).toBe('after');
    expect(afterLayout.yields.get('/proj/notes/a.md')).toBe('up');
    expect(afterLayout.yields.get('/proj/notes/b.md')).toBe('down');
  });

  it('keeps the hovered folder row steady and yields rows below it downward on inside hover', () => {
    const layout = computeExplorerYield(rows, '/proj/readme.md', {
      dropDirectory: '/proj/notes',
      hoveredPath: '/proj/notes',
      hoveredEdge: 'inside',
      expandCandidate: null,
    });
    expect(layout.dropEdgePath).toBeNull();
    expect(layout.dropEdge).toBeNull();
    expect(layout.yields.has('/proj')).toBe(false);
    expect(layout.yields.has('/proj/notes')).toBe(false);
    expect(layout.yields.get('/proj/notes/a.md')).toBe('down');
    expect(layout.yields.get('/proj/notes/b.md')).toBe('down');
    expect(layout.yields.has('/proj/readme.md')).toBe(false);
  });

  it('anchors at the tail of the target folder when hovering empty group space', () => {
    const layout = computeExplorerYield(rows, '/proj/readme.md', {
      dropDirectory: '/proj/notes',
      hoveredPath: null,
      hoveredEdge: null,
      expandCandidate: null,
    });
    expect(layout.dropEdgePath).toBe('/proj/notes/b.md');
    expect(layout.dropEdge).toBe('after');
    expect(layout.yields.get('/proj/notes/a.md')).toBe('up');
    expect(layout.yields.get('/proj/notes/b.md')).toBe('up');
  });
});

describe('resolveExplorerDrop with stable slot geometry', () => {
  function buildTreeDom() {
    document.body.innerHTML = '';
    const body = document.createElement('div');
    body.className = 'explorer-body';
    stubRect(body, makeRect(0, 300));

    const addSlot = (
      container: HTMLElement,
      opts: { path: string; parent: string; isDir?: boolean; top: number; height?: number },
    ) => {
      const wrap = document.createElement('div');
      const slot = document.createElement('div');
      slot.className = 'explorer-row-slot';
      slot.dataset.slotPath = opts.path;
      slot.dataset.slotParent = opts.parent;
      if (opts.isDir) slot.dataset.slotDirectory = opts.path;
      const row = document.createElement('div');
      row.className = 'explorer-row';
      row.dataset.entryPath = opts.path;
      if (opts.path !== '/proj') row.dataset.entryParent = opts.parent;
      if (opts.isDir) row.dataset.entryDirectory = 'true';
      const rect = makeRect(opts.top, opts.height ?? 30);
      stubRect(slot, rect);
      stubRect(row, rect);
      slot.append(row);
      wrap.append(slot);
      container.append(wrap);
      return { wrap, slot, row };
    };

    const rootNode = addSlot(body, { path: '/proj', parent: '/proj', isDir: true, top: 6 });
    const rootGroup = document.createElement('div');
    rootGroup.className = 'explorer-group';
    rootGroup.dataset.groupPath = '/proj';
    stubRect(rootGroup, makeRect(36, 180));
    rootNode.wrap.append(rootGroup);

    const notesNode = addSlot(rootGroup, {
      path: '/proj/notes',
      parent: '/proj',
      isDir: true,
      top: 36,
    });
    const notesGroup = document.createElement('div');
    notesGroup.className = 'explorer-group';
    notesGroup.dataset.groupPath = '/proj/notes';
    // Includes 30px empty padding space below b.md (top 66..156)
    stubRect(notesGroup, makeRect(66, 90));
    notesNode.wrap.append(notesGroup);

    addSlot(notesGroup, { path: '/proj/notes/a.md', parent: '/proj/notes', top: 66 });
    addSlot(notesGroup, { path: '/proj/notes/b.md', parent: '/proj/notes', top: 96 });

    addSlot(rootGroup, {
      path: '/proj/archive',
      parent: '/proj',
      isDir: true,
      top: 156,
    });
    addSlot(rootGroup, { path: '/proj/readme.md', parent: '/proj', top: 186 });

    document.body.append(body);
    return body;
  }

  it('resolves parent folder when hovering a file inside an expanded folder and applies midpoint hysteresis', () => {
    const body = buildTreeDom();
    const expanded = new Set(['/proj', '/proj/notes']);
    const drag = { path: '/proj/readme.md', parent: '/proj' };

    // a.md slot spans y = 66..96, midpoint = 81.
    const topHalf = resolveExplorerDrop(body, '/proj', drag, expanded, 80, 72, null);
    expect(topHalf).toEqual<DropResolution>({
      dropDirectory: '/proj/notes',
      hoveredPath: '/proj/notes/a.md',
      hoveredEdge: 'before',
      expandCandidate: null,
    });

    // Moving 2px past midpoint (y = 83, within ±3px hysteresis) keeps 'before' to prevent oscillation.
    const withinHysteresis = resolveExplorerDrop(body, '/proj', drag, expanded, 80, 83, topHalf);
    expect(withinHysteresis.hoveredEdge).toBe('before');

    // Moving clearly past hysteresis (y = 86) flips cleanly to 'after'.
    const bottomHalf = resolveExplorerDrop(body, '/proj', drag, expanded, 80, 86, withinHysteresis);
    expect(bottomHalf.hoveredEdge).toBe('after');
  });

  it('resolves empty space inside an expanded folder group and explorer body bottom', () => {
    const body = buildTreeDom();
    const expanded = new Set(['/proj', '/proj/notes']);

    // Empty area inside notesGroup (y = 140, below b.md bottom 126, inside notesGroup bottom 156)
    const inNotesGroup = resolveExplorerDrop(
      body,
      '/proj',
      { path: '/proj/readme.md', parent: '/proj' },
      expanded,
      80,
      140,
    );
    expect(inNotesGroup).toEqual<DropResolution>({
      dropDirectory: '/proj/notes',
      hoveredPath: null,
      hoveredEdge: null,
      expandCandidate: null,
    });

    // Empty area at bottom of explorer-body (y = 260, below rootGroup bottom 216)
    const inExplorerBody = resolveExplorerDrop(
      body,
      '/proj',
      { path: '/proj/notes/a.md', parent: '/proj/notes' },
      expanded,
      80,
      260,
    );
    expect(inExplorerBody).toEqual<DropResolution>({
      dropDirectory: '/proj',
      hoveredPath: null,
      hoveredEdge: null,
      expandCandidate: null,
    });

    // Outside explorer-body bounds returns empty resolution.
    const outside = resolveExplorerDrop(
      body,
      '/proj',
      { path: '/proj/notes/a.md', parent: '/proj/notes' },
      expanded,
      320,
      100,
    );
    expect(outside.dropDirectory).toBeNull();
  });

  it('sets expandCandidate for collapsed folders and blocks self/descendant/same-parent drops', () => {
    const body = buildTreeDom();
    const expanded = new Set(['/proj', '/proj/notes']);

    // Collapsed archive folder at y = 156..186
    const collapsedFolder = resolveExplorerDrop(
      body,
      '/proj',
      { path: '/proj/readme.md', parent: '/proj' },
      expanded,
      80,
      170,
    );
    expect(collapsedFolder).toEqual<DropResolution>({
      dropDirectory: '/proj/archive',
      hoveredPath: '/proj/archive',
      hoveredEdge: 'inside',
      expandCandidate: '/proj/archive',
    });

    // Dragging archive onto itself does not expand or allow drop.
    const selfDrop = resolveExplorerDrop(
      body,
      '/proj',
      { path: '/proj/archive', parent: '/proj' },
      expanded,
      80,
      170,
    );
    expect(selfDrop.dropDirectory).toBeNull();
    expect(selfDrop.expandCandidate).toBeNull();

    // Dragging notes onto a file inside notes is blocked.
    const descendantDrop = resolveExplorerDrop(
      body,
      '/proj',
      { path: '/proj/notes', parent: '/proj' },
      expanded,
      80,
      72,
    );
    expect(descendantDrop.dropDirectory).toBeNull();

    // Dragging readme.md onto explorer-body empty space (root === parent) is blocked.
    const sameParent = resolveExplorerDrop(
      body,
      '/proj',
      { path: '/proj/readme.md', parent: '/proj' },
      expanded,
      80,
      260,
    );
    expect(sameParent.dropDirectory).toBeNull();
  });
});
