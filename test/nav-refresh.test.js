'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LynxView, obsidian } = require('./load');

function setup() {
  const view = Object.create(LynxView.prototype);
  const files = new Map();
  const root = { children: [] };
  const handlers = {};
  const on = (name, fn) => { handlers[name] = fn; };
  view.app = {
    vault: { on, getRoot: () => root, getMarkdownFiles: () => [...files.values()],
      getAbstractFileByPath: (path) => files.get(path) },
    metadataCache: { on, getFileCache: (file) => file.cache },
    workspace: { on },
  };
  view.plugin = { isHidden: () => false, saveSoon() {}, settings: {
    showNotes: true, showNavTags: true, showFolders: true, selection: { type: 'all' },
    expandedTags: ['work'], expandedFolders: [], tagIcons: {}, folderIcons: {}, folderSortOrders: {}, hiddenFolders: [],
  } };
  view.navEl = { doc: {}, empty() {}, createDiv() {}, scrollTop: 0 };
  view.navItem = (_, row) => {
    row.item = { toggleClass(name, on) { this[name] = on; } };
    view.navRows.push(row);
  };
  view.makeDropTarget = () => {};
  view.registerEvent = () => {};
  view.needFullIndex = true;
  view.indexChanges = new Set();
  view.previewCache = new Map();
  view.dirty = new Set();
  view.picked = new Set();
  view.listScroll = {};
  view.listRefreshes = 0;
  view.refreshList = () => view.listRefreshes++;
  view.registerVaultEvents();
  view.refresh(true);
  function edit(path, ...tags) {
    const file = files.get(path) ?? Object.assign(new obsidian.TFile(), { path, extension: 'md' });
    file.cache = { tags: tags.map((tag) => ({ tag })) };
    files.set(path, file);
    handlers.changed(file);
  }
  return { view, edit, root, handlers };
}

test('ordinary edits preserve tag nodes, navigation rows and cursor while refreshing the list', () => {
  const { view, edit } = setup();
  edit('A.md', '#Work/Sub');
  const rows = view.navRows;
  const node = view.index.tagMap.get('work/sub');
  view.navEl.scrollTop = 42;
  view.navIndex = 2;
  const before = view.listRefreshes;
  edit('A.md', '#Work/Sub');
  assert.equal(view.listRefreshes, before + 1);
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

test('Untagged appears and disappears independently of the Tags setting', () => {
  const { view, edit } = setup();
  view.s.showNavTags = false;
  edit('A.md');
  const rows = view.navRows;
  assert.equal(rows[1].label, 'Untagged');
  edit('B.md');
  edit('A.md', '#Work');
  assert.equal(view.navRows, rows);
  edit('B.md', '#Other');
  assert.deepEqual(view.navRows.map((r) => r.label), ['Notes']);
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
