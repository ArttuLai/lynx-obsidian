'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LynxView } = require('./load');

function key(target, name, extra = {}) {
  return { target, key: name, preventDefault() { this.handled = true; }, stopPropagation() {}, ...extra };
}

function setup() {
  const view = Object.create(LynxView.prototype);
  const editor = { openFile: async (file, options) => {
    assert.equal(options.active, false);
    view.previews.push(file.path);
  } };
  view.app = { workspace: {
    getLeaf: () => editor, getMostRecentLeaf: () => editor,
    setActiveLeaf(leaf, opts) { assert.equal(leaf, editor); if (opts.focus) view.focus = 'editor'; },
  } };
  view.plugin = { settings: { showFolders: true } };
  view.paths = ['Pinned', 'A', 'B', 'C'];
  view.items = view.paths.map((path) => ({ path }));
  view.entries = view.items.map((file, fileIndex) => ({ file, fileIndex }));
  view.entryIndex = new Map(view.paths.map((path, i) => [path, i]));
  view.activePath = view.paths[0];
  view.previews = [];
  view.picked = new Set();
  view.ensureVisible = (index) => { view.scrolled = index; };
  view.listScroll = { focus() { view.focus = 'list'; }, addClass() {} };
  view.navEl = { addClass() {}, focus() { view.focus = 'tree'; } };
  view.markNavCursor = () => {};
  view.navIndex = 0;
  view.select = (sel, pane) => { view.selected = sel; view.pane = pane; };
  view.navRows = [
    { depth: 0, onSelect: () => { view.search = true; } },
    { depth: 0, collection: { type: 'folder', path: 'Work' }, hasChildren: true, expanded: false,
      onToggle() { this.expanded = !this.expanded; } },
    { depth: 1, collection: { type: 'folder', path: 'Work/Sub' } },
    { depth: 0, collection: { type: 'tag', key: 'todo' } },
  ];
  return view;
}

test('j and k preview in display order, h returns to the selected tag and l focuses the editor', async () => {
  const v = setup();
  const press = (name) => v.onListKey(key(v.listScroll, name));
  v.focusList();
  await press('j');
  assert.equal(v.activePath, 'A');
  assert.equal(v.focus, 'list');
  assert.equal(v.scrolled, 1);
  await press('k');
  await press('k');
  assert.deepEqual(v.previews, ['A', 'Pinned']);
  await press('l');
  assert.equal(v.focus, 'editor');
  v.navRows[3].selected = true;
  v.plugin.settings.selection = v.navRows[3].collection;
  v.reveal = () => assert.fail('must preserve the tag');
  await press('h');
  assert.equal(v.navIndex, 3);
  assert.equal(v.focus, 'tree');
  v.onNavKey(key(v.navEl, 'Escape'));
  assert.equal(v.focus, 'editor');
});

test('h reopens collapsed ancestors of the selected nested tag', async () => {
  const v = setup();
  const selection = { type: 'tag', key: 'work/projects/todo' };
  Object.assign(v.plugin.settings, { selection, expandedTags: ['work'] });
  v.plugin.saveSoon = () => {};
  v.renderNav = () => {
    assert.deepEqual(v.s.expandedTags, ['work', 'work/projects']);
    v.navIndex = v.navRows.push({ collection: selection, selected: true }) - 1;
  };
  await v.onListKey(key(v.listScroll, 'h'));
  assert.equal(v.navRows[v.navIndex].collection, selection);
  assert.equal(v.focus, 'tree');
});

test('a delayed preview leaves focus in the editor after the user clicks away', async () => {
  const v = setup();
  let finish;
  v.app.workspace.getLeaf().openFile = () => new Promise((resolve) => { finish = resolve; });
  v.focusList();
  const opening = v.onListKey(key(v.listScroll, 'j'));
  v.focusEditor();
  finish();
  await opening;
  assert.equal(v.activePath, 'A');
  assert.equal(v.focus, 'editor');
});

test('preview and range selection cross group headers without scanning paths', async () => {
  const v = setup();
  v.entries.splice(1, 0, { kind: 'group' });
  v.entryIndex = new Map(v.entries.map((entry, i) => [entry.file?.path ?? 'group:Work', i]));
  v.paths.indexOf = () => assert.fail('unexpected linear lookup');
  await v.onListKey(key(v.listScroll, 'j'));
  assert.equal(v.activePath, 'A');
  assert.equal(v.scrolled, 2);
  await v.onListKey(key(v.listScroll, 'ArrowUp', { shiftKey: true }));
  assert.deepEqual([...v.picked], ['Pinned', 'A']);
  assert.equal(v.scrolled, 0);
});

test('rapid j repeats land on the requested note before Enter leaves the list', async () => {
  const v = setup();
  const presses = ['j', 'j', 'j', 'Enter'].map((name) => v.onListKey(key(v.listScroll, name)));
  await Promise.all(presses);
  assert.equal(v.activePath, 'C');
  assert.equal(v.focus, 'editor');
});

test('tree keys preview collections, expand, visit parents and enter the list', () => {
  const v = setup();
  const press = (name) => v.onNavKey(key(v.navEl, name));
  press('j');
  assert.equal(v.selected.path, 'Work');
  assert.equal(v.pane, 'nav');
  press('l');
  assert.equal(v.navRows[1].expanded, true);
  press('j');
  assert.equal(v.selected.path, 'Work/Sub');
  press('h');
  assert.equal(v.selected.path, 'Work');
  press('h');
  assert.equal(v.navRows[1].expanded, false);
  press(' ');
  assert.equal(v.navRows[1].expanded, true);
  press('Enter');
  assert.equal(v.focus, 'list');
  press('k');
  assert.equal(v.search, undefined);
  press('Enter');
  assert.equal(v.search, true);
});

test('l previews the first visible note when the active note is outside the folder', async () => {
  const v = setup();
  v.navIndex = 2;
  v.activePath = 'Elsewhere';
  const opening = v.onNavKey(key(v.navEl, 'l'));
  assert.equal(v.activePath, 'Elsewhere');
  assert.deepEqual([...v.highlighted()], ['Pinned']);
  assert.equal(v.scrolled, 0);
  await opening;
  assert.deepEqual(v.previews, ['Pinned']);
  assert.equal(v.scrolled, 0);
  assert.equal(v.focus, 'list');
  await v.onListKey(key(v.listScroll, 'j'));
  assert.equal(v.activePath, 'A');
});

test('Enter scrolls to the active note in a tag without reopening it', async () => {
  const v = setup();
  v.navIndex = 3;
  v.activePath = 'B';
  await v.onNavKey(key(v.navEl, 'Enter'));
  assert.deepEqual(v.previews, []);
  assert.equal(v.scrolled, 2);
  assert.equal(v.focus, 'list');
});

test('entering an empty folder keeps the tree visible and focused', async () => {
  const v = setup();
  v.navIndex = 2;
  v.navEl.focus();
  v.items = v.paths = [];
  v.entries = [];
  v.entryIndex.clear();
  await v.onNavKey(key(v.navEl, 'l'));
  assert.equal(v.pane, 'nav');
  assert.equal(v.focus, 'tree');
  assert.deepEqual(v.previews, []);
});

test('empty lists allow escape and navigation, while modified keys and text inputs are ignored', async () => {
  const v = setup();
  v.items = [];
  for (const e of [key({}, 'j'), key(v.listScroll, 'j', { ctrlKey: true }), key(v.listScroll, 'k', { isComposing: true })]) {
    await v.onListKey(e);
    assert.equal(e.handled, undefined);
  }
  await v.onListKey(key(v.listScroll, 'h'));
  assert.equal(v.focus, 'tree');
  await v.onListKey(key(v.listScroll, 'Escape'));
  assert.equal(v.focus, 'editor');
});

test('G and gg preview the last and first notes in collection order', async () => {
  const v = setup();
  const press = (name, opts) => v.onListKey(key(v.listScroll, name, opts));
  v.focusList();
  await press('G', { shiftKey: true });
  assert.equal(v.scrolled, 3);
  await press('g');
  await press('g', { repeat: true });
  assert.deepEqual(v.previews, ['C']);
  await press('g');
  assert.deepEqual(v.previews, ['C', 'Pinned']);
  assert.equal(v.scrolled, 0);
  assert.equal(v.focus, 'list');
});

test('other keys interrupt gg and modified G shortcuts pass through', async () => {
  const v = setup();
  for (const name of ['g', 'j', 'g']) await v.onListKey(key(v.listScroll, name));
  for (const name of ['g', 'G']) {
    const e = key(v.listScroll, name, { metaKey: true });
    await v.onListKey(e);
    assert.equal(e.handled, undefined);
  }
  assert.deepEqual(v.previews, ['A']);
});
