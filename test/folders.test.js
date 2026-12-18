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
