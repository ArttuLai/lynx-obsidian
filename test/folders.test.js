'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { folderNameError, newFolderPath, LynxView, obsidian } = require('./load');

test('folderNameError accepts ordinary names', () => {
  assert.equal(folderNameError('Projects'), null);
  assert.equal(folderNameError('2026 notes'), null);
});

test('folderNameError rejects empty names and path separators', () => {
  assert.match(folderNameError(''), /Enter a folder name/);
  for (const name of ['a/b', 'a\\b', 'a:b']) {
    assert.match(folderNameError(name), /can’t contain/);
  }
});

test('newFolderPath puts top-level folders at the vault root', () => {
  assert.equal(newFolderPath('/', 'Projects'), 'Projects');
  assert.equal(newFolderPath('', 'Projects'), 'Projects');
});

test('newFolderPath nests inside the parent folder', () => {
  assert.equal(newFolderPath('Work', 'Projects'), 'Work/Projects');
  assert.equal(newFolderPath('Work/2026', 'Projects'), 'Work/2026/Projects');
});

test('folder menus keep Lynx rename and delegate deletion to Obsidian', (t) => {
  const view = Object.create(LynxView.prototype);
  const folder = { path: 'Projects' };
  const titles = [];
  const item = {
    setTitle(title) { titles.push(title); return this; },
    setIcon() { return this; }, onClick() { return this; },
  };
  Object.assign(obsidian.Menu.prototype, {
    addItem(build) { build(item); }, addSeparator() {}, showAtMouseEvent() {},
  });
  t.after(() => {
    for (const key of ['addItem', 'addSeparator', 'showAtMouseEvent']) delete obsidian.Menu.prototype[key];
  });
  view.addSortItem = view.addIconItem = () => {};
  view.app = { workspace: { trigger(event, menu, target) {
    assert.equal(event, 'file-menu');
    assert.equal(target, folder);
    menu.addItem((i) => i.setTitle('Delete'));
  } } };
  view.folderMenu({}, folder);
  assert.ok(titles.includes('Rename…'));
  assert.deepEqual(titles.filter((title) => title.startsWith('Delete')), ['Delete']);
});

test('deleting a parent clears descendant navigation state after the vault event', () => {
  const view = Object.create(LynxView.prototype);
  view.plugin = { saveSoon() {}, settings: {
    selection: { type: 'folder', path: 'Work/Sub' }, showFolders: true,
    expandedFolders: ['Work', 'Work/Sub', 'Workshop'], folderIcons: {}, folderSortOrders: {},
  } };
  view.picked = new Set(['Work/Sub/A.md']);
  view.listScroll = { scrollTop: 125 };
  view.onDelete(Object.assign(new obsidian.TFolder(), { path: 'Work' }));
  assert.deepEqual(view.s.selection, { type: 'all' });
  assert.deepEqual(view.s.expandedFolders, ['Workshop']);
  assert.equal(view.picked.size, 0);
  assert.equal(view.listScroll.scrollTop, 0);
});

test('Notes shares the Search section and top-level folders have no parent row', () => {
  const view = Object.create(LynxView.prototype);
  const root = { children: [] };
  const makeFolder = (name, children = []) => Object.assign(new obsidian.TFolder(), { name, path: name, children });
  root.children.push(makeFolder('Work', [makeFolder('Meetings')]));
  const settings = { showSearch: true, showFolders: true, folderIcons: {},
    expandedFolders: ['Work'], selection: { type: 'all' } };
  view.app = { vault: { getRoot: () => root } };
  view.plugin = { settings, isHidden: () => false };
  const rows = [];
  view.navEl = { empty() { rows.length = 0; }, createDiv() { rows.push('|'); } };
  view.navEl.doc = {};
  view.headerIcon = { empty() {} };
  view.navItem = (_, row) => {
    row.item = { toggleClass() {} };
    view.navRows.push(row);
    rows.push(row);
  };
  view.makeDropTarget = () => {};
  const labels = () => rows.map((row) => row.label ?? row);
  view.renderNav();
  assert.deepEqual(labels(), ['Search', 'Notes', '|', 'Work', 'Meetings']);
  assert.equal(rows[1].icon, 'layers');
  assert.equal(rows[1].selected, true);
  assert.equal(rows[1].hasChildren, true);
  assert.equal(rows[3].depth, 0);
  assert.equal(rows[4].depth, 1);
  settings.showFolders = false;
  view.renderNav();
  assert.deepEqual(labels(), ['Search', 'Notes']);
  settings.showSearch = false;
  settings.selection = null;
  view.validateSelection();
  view.renderNav();
  assert.deepEqual(labels(), ['Notes']);
  assert.equal(settings.selection.type, 'all');
});
