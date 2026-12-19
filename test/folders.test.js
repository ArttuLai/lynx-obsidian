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

test('folder deletion excludes the root and leaves the selection alone on cancellation', async () => {
  const view = Object.create(LynxView.prototype);
  const prompts = [];
  view.app = { fileManager: { promptForDeletion: async (folder) => { prompts.push(folder); return false; } } };
  view.plugin = { settings: { selection: { type: 'folder', path: 'Projects' } } };
  const root = { isRoot: () => true };
  const folder = { isRoot: () => false, path: 'Projects' };
  await view.deleteFolder(root);
  await view.deleteFolder(folder);
  assert.deepEqual(prompts, [folder]);
  assert.equal(view.s.selection.path, 'Projects');
});

test('deleting a parent clears descendant navigation state after the vault event', () => {
  const view = Object.create(LynxView.prototype);
  view.plugin = { saveSoon() {}, settings: {
    selection: { type: 'folder', path: 'Work/Sub' }, showFolders: true, showNotes: true,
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
  const settings = { showSearch: true, showNotes: true, showFolders: true, folderIcons: {},
    expandedFolders: ['Work'], selection: { type: 'all' } };
  view.app = { vault: { getRoot: () => root } };
  view.plugin = { settings, isHidden: () => false };
  const rows = [];
  view.navEl = { empty() { rows.length = 0; }, createDiv() { rows.push('|'); } };
  view.navEl.doc = {};
  view.navItem = (_, row) => {
    row.item = { toggleClass() {} };
    view.navRows.push(row);
    rows.push(row);
  };
  view.makeDropTarget = () => {};
  view.showsUntagged = () => false;
  const labels = () => rows.map((row) => row.label ?? row);
  view.renderNav();
  assert.deepEqual(labels(), ['Search', 'Notes', '|', 'Work', 'Meetings']);
  assert.equal(rows[1].icon, 'layers');
  assert.equal(rows[1].selected, true);
  assert.equal(rows[1].onToggle, undefined);
  assert.equal(rows[3].depth, 0);
  assert.equal(rows[4].depth, 1);
  settings.showFolders = false;
  view.renderNav();
  assert.deepEqual(labels(), ['Search', 'Notes']);
  settings.showNotes = false;
  settings.showFolders = true;
  view.validateSelection();
  view.renderNav();
  assert.deepEqual(labels(), ['Search', '|', 'Work', 'Meetings']);
  assert.equal(settings.selection.path, 'Work');
});
