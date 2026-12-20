'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LynxView, obsidian } = require('./load');

function setup(options = {}) {
  const view = Object.create(LynxView.prototype);
  const files = new Map();
  const getFiles = () => [...files.values()].filter((f) => f instanceof obsidian.TFile);
  const root = { children: [] };
  const handlers = {};
  const on = (name, fn) => { handlers[name] = fn; };
  view.app = {
    vault: { on, getRoot: () => root, getMarkdownFiles: getFiles, getFiles,
      getAbstractFileByPath: (path) => files.get(path) },
    metadataCache: { on, getFileCache: (file) => file.cache },
    workspace: { on },
  };
  view.plugin = { isHidden: () => false, saveSoon() {}, settings: {
    showNavTags: true, showFolders: true, selection: { type: 'all' },
    expandedTags: ['work'], expandedFolders: [], tagIcons: {}, folderIcons: {}, folderSortOrders: {}, hiddenFolders: [],
    tagSortOrders: {}, pinned: [], sortOrder: 'modified-desc', groupBy: 'none', ...options,
  } };
  view.navEl = { doc: {}, empty() {}, createDiv() {}, scrollTop: 0 };
  view.navItem = (_, row) => {
    row.item = { toggleClass(name, on) { this[name] = on; } };
    view.navRows.push(row);
  };
  view.makeDropTarget = () => {};
  view.registerEvent = () => {};
  view.needFullIndex = true;
  view.previewCache = new Map();
  view.dirty = new Set();
  view.picked = new Set();
  view.listScroll = {};
  view.entryIndex = new Map();
  view.rendered = new Map();
  view.geo = { rowH: 50 };
  view.applyGeometry = () => {};
  view.spacer = { style: {} };
  view.headerTitle = { setText() {} };
  view.headerIcon = { empty() {} };
  view.emptyEl = { setText() {}, toggle() {} };
  view.renderRows = () => {};
  view.registerVaultEvents();
  view.refresh(true);
  function edit(path, ...tags) {
    const file = files.get(path) ?? Object.assign(new obsidian.TFile(), {
      path, basename: path.slice(0, -3), extension: 'md', stat: { ctime: 1, mtime: 1 },
    });
    file.cache = { tags: tags.map((tag) => ({ tag })) };
    files.set(path, file);
    handlers.changed(file);
  }
  return { view, edit, root, handlers, files };
}

test('ordinary edits preserve tag nodes, navigation rows and cursor while refreshing the list', () => {
  const { view, edit } = setup();
  edit('A.md', '#Work/Sub');
  const rows = view.navRows;
  const node = view.index.tagMap.get('work/sub');
  view.navEl.scrollTop = 42;
  view.navIndex = 2;
  const before = view.entries;
  const row = { empty() {} };
  view.rendered.set('A.md', row);
  let refreshed;
  view.fillRow = (el) => { refreshed = el; };
  edit('A.md', '#Work/Sub');
  assert.equal(view.entries, before);
  assert.equal(refreshed, row);
  assert.equal(view.navRows, rows);
  assert.equal(view.navIndex, 2);
  assert.equal(view.navEl.scrollTop, 42);
  assert.equal(view.index.tagMap.get('work/sub'), node);
  edit('B.md', '#Work/Sub');
  assert.equal(view.navRows, rows);
  assert.deepEqual([...node.files], ['A.md', 'B.md']);
  edit('C.md', '#Other');
  const withOther = view.navRows;
  edit('C.md', '#Other', '#Work/Sub');
  assert.equal(view.navRows, withOther);
  assert.ok(node.files.has('C.md'));
  edit('C.md', '#Other');
  assert.equal(view.navRows, withOther);
  assert.equal(node.files.has('C.md'), false);
});

test('selection moves in place and removing the last selected tag falls back to Notes', () => {
  const { view, edit } = setup();
  edit('A.md', '#Work/Sub');
  const rows = view.navRows;
  view.select(rows[2].collection);
  assert.equal(view.navRows, rows);
  assert.equal(view.navIndex, 2);
  assert.equal(rows[0].item['is-selected'], false);
  assert.equal(rows[2].item['is-selected'], true);
  edit('A.md', '#Work/Other');
  assert.deepEqual(view.navRows.map((r) => r.label), ['Notes', 'Work', 'Other']);
  assert.equal(view.navIndex, 0);
  assert.equal(view.navRows[0].item['is-selected'], true);
  edit('A.md', '#Work/OTHER');
  assert.equal(view.navRows[2].label, 'OTHER');
});

test('header follows collection icons even when a selected child is hidden', () => {
  const { view, edit } = setup({ showIcons: true });
  assert.equal(view.selectionIcon(), 'layers');
  view.select({ type: 'untagged' });
  view.navRows[0].onToggle();
  assert.equal(view.selectionIcon(), 'tags');
  edit('A.md', '#Work/Sub');
  view.select({ type: 'tag', key: 'work' });
  assert.equal(view.selectionIcon(), 'tag');
  view.toggleExpanded('expandedTags', 'work');
  assert.equal(view.selectionIcon(), 'tags');
  view.s.tagIcons['work/sub'] = 'star';
  view.select({ type: 'tag', key: 'work/sub' });
  assert.equal(view.selectionIcon(), 'star');
  view.toggleExpanded('expandedTags', 'work');
  assert.equal(view.selectionIcon(), 'star');
});

test('Notes toggles an always-available Untagged child even with Tags hidden', () => {
  const { view, edit } = setup({ showNavTags: false, notesExpanded: false });
  assert.equal(view.navRows.length, 1);
  view.navRows[0].onToggle();
  const rows = view.navRows;
  assert.equal(rows[0].expanded, true);
  assert.equal(rows[1].depth, 1);
  assert.equal(rows[1].icon, 'tags');
  assert.equal(rows[1].label, 'Untagged');
  view.select(rows[1].collection);
  assert.deepEqual(view.paths, []);
  edit('A.md');
  assert.deepEqual(view.paths, ['A.md']);
  edit('A.md', '#Work');
  assert.deepEqual(view.paths, []);
  assert.equal(view.s.selection.type, 'untagged');
  assert.equal(view.navRows, rows);
  rows[0].onToggle();
  assert.equal(view.navRows.length, 1);
  view.navEl.addClass = view.navEl.focus = view.markNavCursor = () => {};
  view.focusTree();
  assert.equal(view.s.notesExpanded, true);
  assert.equal(view.navIndex, 1);
});

test('pointer toggles preserve tree scroll even when the tree has focus', () => {
  const { view, edit } = setup();
  edit('A.md', '#Work/Sub');
  const nav = view.navEl;
  nav.doc.activeElement = nav;
  nav.hasClass = () => false;
  nav.empty = () => { nav.scrollTop = 0; };
  view.markNavCursor = () => { nav.scrollTop = 8; };
  nav.scrollTop = 448;
  view.navRows[1].onToggle();
  assert.equal(nav.scrollTop, 448);
  view.navRows[1].onToggle();
  assert.equal(nav.scrollTop, 448);
  nav.hasClass = (name) => name === 'is-keyboard';
  view.renderNav();
  assert.equal(nav.scrollTop, 8);
});

test('Notes uses the same keyboard expansion and parent navigation as folders', () => {
  const { view } = setup({ notesExpanded: false });
  view.navEl.addClass = view.markNavCursor = () => {};
  const press = (key) => view.onNavKey({ target: view.navEl, key, preventDefault() {}, stopPropagation() {} });
  press('l');
  assert.equal(view.s.notesExpanded, true);
  press('j');
  assert.equal(view.s.selection.type, 'untagged');
  press('h');
  assert.equal(view.s.selection.type, 'all');
  press('h');
  assert.equal(view.s.notesExpanded, false);
  press(' ');
  assert.equal(view.s.notesExpanded, true);
});

test('folder events still rebuild the tree on creation, rename and deletion', () => {
  const { view, root, handlers } = setup();
  const folder = Object.assign(new obsidian.TFolder(), { path: 'Work', name: 'Work', children: [] });
  root.children.push(folder);
  handlers.create(folder);
  assert.equal(view.navRows[1].label, 'Work');
  folder.path = folder.name = 'New';
  handlers.rename(folder, 'Work');
  assert.equal(view.navRows[1].label, 'New');
  root.children.pop();
  handlers.delete(folder);
  assert.equal(view.navRows.length, 1);
});

test('modification order rebuilds only when a note crosses a neighbor in its section', () => {
  const { view, edit, files } = setup({ pinned: ['Pin.md'] });
  for (const path of ['Pin.md', 'A.md', 'B.md']) edit(path);
  const original = view.entries;
  view.listScroll.scrollTop = 90;
  view.activePath = 'B.md';
  files.get('A.md').stat.mtime = 10;
  edit('A.md');
  assert.equal(view.entries, original); // newer than the pin, but already first among unpinned notes
  files.get('B.md').stat.mtime = 20;
  edit('B.md');
  assert.deepEqual(view.paths, ['Pin.md', 'B.md', 'A.md']);
  assert.equal(view.listScroll.scrollTop, 90);
  assert.equal(view.activePath, 'B.md');
  assert.equal(view.entryIndex.get('B.md'), 1);
});

test('created order ignores mtime and honors the collection override when ctime changes', () => {
  const { view, edit, files } = setup({ folderSortOrders: { '/': 'created-asc' } });
  edit('A.md');
  edit('B.md');
  const original = view.entries;
  files.get('B.md').stat.mtime = 30;
  edit('B.md');
  assert.equal(view.entries, original);
  files.get('A.md').stat.ctime = 10;
  edit('A.md');
  assert.deepEqual(view.paths, ['B.md', 'A.md']);
});

test('date groups follow modification dates even when sorting by title', () => {
  const { view, edit, files } = setup({ groupBy: 'date', sortOrder: 'title-asc' });
  edit('A.md');
  edit('B.md');
  const original = view.entries;
  files.get('B.md').stat.mtime = 20;
  edit('B.md');
  assert.equal(view.entries, original);
  files.get('B.md').stat.mtime = Date.now();
  edit('B.md');
  assert.equal(view.entries[0].key, 'group:today');
  assert.deepEqual(view.paths, ['B.md', 'A.md']);
  const today = view.entries;
  view.listDay = 'previous day';
  edit('B.md');
  assert.notEqual(view.entries, today);
});

test('nested tags and Untagged update membership even when the tree stays the same', () => {
  const { view, edit } = setup({ notesExpanded: true });
  edit('A.md', '#Work/Sub');
  edit('B.md');
  edit('C.md');
  view.select({ type: 'tag', key: 'work' });
  const rows = view.navRows;
  const original = view.entries;
  edit('B.md');
  assert.equal(view.entries, original);
  edit('B.md', '#Work/Sub');
  assert.deepEqual(view.paths, ['A.md', 'B.md']);
  edit('B.md');
  assert.deepEqual(view.paths, ['A.md']);
  view.select({ type: 'untagged' });
  edit('B.md', '#Work/Sub');
  assert.deepEqual(view.paths, ['C.md']);
  assert.equal(view.navRows, rows);
});

test('folder membership follows moves and ignores edits outside the folder', () => {
  const { view, edit, files, handlers, root } = setup();
  const folder = Object.assign(new obsidian.TFolder(), { name: 'Work', path: 'Work', children: [] });
  root.children.push(folder);
  files.set('Work', folder);
  handlers.create(folder);
  view.select({ type: 'folder', path: 'Work' });
  const original = view.entries;
  edit('A.md');
  assert.equal(view.entries, original);
  const file = files.get('A.md');
  files.delete('A.md');
  file.path = 'Work/A.md';
  file.parent = folder;
  folder.children.push(file);
  files.set(file.path, file);
  handlers.rename(file, 'A.md');
  assert.deepEqual(view.paths, ['Work/A.md']);
  folder.children.pop();
  files.delete(file.path);
  handlers.delete(file);
  assert.deepEqual(view.paths, []);
});

test('compact edits retain the title row while a case-only tag rename updates the heading', () => {
  const { view, edit } = setup({ density: 'compact' });
  edit('A.md', '#Work');
  view.select({ type: 'tag', key: 'work' });
  const entries = view.entries;
  let heading;
  view.headerTitle.setText = (text) => { heading = text; };
  view.rendered.set('A.md', { empty() { assert.fail('unexpected row redraw'); } });
  edit('A.md', '#WORK');
  assert.equal(heading, 'WORK');
  assert.equal(view.entries, entries);
});

test('batched edits sort within folder groups without crossing their headers', () => {
  const { view, edit, files } = setup({ groupBy: 'folder' });
  for (const path of ['A.md', 'B.md', 'C.md']) edit(path);
  const a = files.get('A.md');
  const b = files.get('B.md');
  const c = files.get('C.md');
  a.parent = b.parent = { path: 'Projects' };
  c.parent = { path: 'Work' };
  view.refresh(true);
  const original = view.entries;
  c.stat.mtime = 100;
  edit('C.md');
  assert.equal(view.entries, original);
  view.scheduleRefresh = () => {};
  a.stat.mtime = 10;
  b.stat.mtime = 20;
  edit('A.md');
  edit('B.md');
  view.refresh(false);
  assert.deepEqual(view.paths, ['B.md', 'A.md', 'C.md']);
  assert.equal(view.dirty.size, 0);
});
