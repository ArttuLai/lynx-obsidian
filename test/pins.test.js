'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildEntries, LynxPlugin, LynxView } = require('./load');

const files = ['A', 'B', 'C', 'D'].map((name, i) => ({
  path: name + '.md', basename: name, parent: { path: i < 2 ? 'Work' : 'Other' },
  stat: { mtime: Date.now() - i * 86400000 },
}));

test('pins precede groups, retain list order and never introduce files from another list', () => {
  const pins = new Set(['D.md', 'B.md', 'missing.md']);
  for (const grouping of ['none', 'folder', 'date']) {
    const rows = buildEntries(files, grouping, 'title-asc', pins);
    assert.deepEqual(rows.slice(0, 2).map((r) => r.key), ['B.md', 'D.md']);
    assert.ok(rows.slice(0, 2).every((r) => r.pinned));
    assert.equal(rows[2].kind, grouping === 'none' ? 'file' : 'group');
    assert.equal(rows.filter((r) => r.file).length, 4);
  }
  const subset = [files[3], files[1]];
  assert.deepEqual(buildEntries(subset, 'date', 'title-desc', pins).map((r) => r.file), subset);
});

test('pin and unpin selections merge with the latest settings', async () => {
  const view = Object.create(LynxView.prototype);
  view.plugin = { settings: { pinned: [] }, async applySettings() {} };
  const item = {
    setTitle(t) { this.title = t; return this; },
    setIcon() { return this; },
    onClick(fn) { this.click = fn; },
  };
  const menu = { addItem(build) { build(item); } };
  view.addPinItem(menu, [files[0]]);
  assert.equal(item.title, 'Pin to top');
  await item.click();
  view.addPinItem(menu, files.slice(0, 2));
  view.s.pinned.push('synced.md');
  await item.click();
  assert.deepEqual(view.s.pinned, ['A.md', 'synced.md', 'B.md']);
  view.addPinItem(menu, files.slice(0, 2));
  assert.equal(item.title, 'Unpin 2 files');
  await item.click();
  assert.deepEqual(view.s.pinned, ['synced.md']);
});

test('synced pins follow file and folder moves and are removed on deletion', async () => {
  const plugin = new LynxPlugin();
  plugin.loadData = async () => ({});
  plugin.settings = await plugin.readSettings();
  assert.deepEqual(plugin.settings.pinned, []);
  plugin.saveSoon = () => {};
  plugin.refreshSettings = () => {};
  plugin.loadData = async () => ({ pinned: ['Work/Sub/A.md', 'Work/B.md', 'Workshop/C.md'] });
  await plugin.onExternalSettingsChange();
  plugin.remapPins('Work', 'New');
  plugin.remapPins('New/B.md', 'B.md');
  assert.deepEqual(plugin.settings.pinned, ['New/Sub/A.md', 'B.md', 'Workshop/C.md']);
  plugin.remapPins('New', null);
  plugin.remapPins('B.md', null);
  assert.deepEqual(plugin.settings.pinned, ['Workshop/C.md']);
});
