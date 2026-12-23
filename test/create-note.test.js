'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LynxView, obsidian } = require('./load');

function setup(selection, fm = {}) {
  const view = Object.create(LynxView.prototype);
  const folder = new obsidian.TFolder();
  const file = { extension: 'md', stat: { ctime: 1, mtime: 1 } };
  const calls = {};
  view.plugin = { settings: { selection } };
  view.index = { tagMap: new Map([['work/ui', { path: 'Work/UI' }]]) };
  view.app = {
    vault: { getAbstractFileByPath: (path) => path === 'Projects' ? folder : null },
    metadataCache: { getFileCache: () => null },
    fileManager: {
      async createNewNote(options) { calls.options = options; return file; },
      async processFrontMatter(target, edit) { assert.equal(target, file); edit(fm); },
    },
    workspace: {
      getActiveFile: () => ({ path: 'Inbox/Current.md' }),
      getLeaf: () => ({ async openFile(target, options) {
        assert.equal(target, file);
        assert.equal(view.creatingNote, file);
        calls.rename = options.eState.rename;
      } }),
    },
  };
  return { view, folder, calls };
}

test('New note passes the selected folder to Obsidian and opens for rename', async () => {
  const { view, folder, calls } = setup({ type: 'folder', path: 'Projects' });
  await view.createNote();
  assert.equal(calls.options.parent, folder);
  assert.equal(calls.rename, 'all');
  assert.equal(view.creatingNote, null);
});

test('tag collection uses default placement and merges the tag into template properties', async () => {
  const fm = { tags: ['draft'], status: 'new' };
  const { view, calls } = setup({ type: 'tag', key: 'work/ui' }, fm);
  await view.createNote();
  assert.equal(calls.options.sourcePath, 'Inbox/Current.md');
  assert.deepEqual([...fm.tags], ['draft', 'Work/UI']);
  assert.equal(fm.status, 'new');
  assert.equal(calls.rename, 'all');
});

test('an unindexed template tag is not duplicated even if casing differs', async () => {
  const fm = { tags: ['work/ui'] };
  const { view } = setup({ type: 'all' }, fm);
  await view.createNote(null, 'Work/UI');
  assert.deepEqual(fm.tags, ['work/ui']);
});
