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

test('list layout indexes headers while keyboard order includes only notes, pins first', () => {
  const view = Object.create(LynxView.prototype);
  const noop = () => {};
  Object.assign(view, {
    plugin: { settings: { pinned: ['B.md'], groupBy: 'folder', sortOrder: 'title-asc' } },
    applyGeometry: noop, geo: { rowH: 50 }, computeItems: () => files,
    entryIndex: new Map(), picked: new Set(), rendered: new Map(), dirty: new Set(),
    headerTitle: { setText: noop }, selectionLabel: noop, spacer: { style: {} },
    emptyEl: { setText: noop, toggle: noop }, renderRows: noop,
  });
  view.refreshList(true);
  assert.deepEqual(view.paths, ['B.md', 'C.md', 'D.md', 'A.md']);
  assert.deepEqual(view.items.map((f) => f.path), view.paths);
  assert.equal(view.entryIndex.get('C.md'), 2);
  assert.equal(view.entryIndex.get('A.md'), 5);
  assert.equal(view.fileIndex('A.md'), 3);
  assert.equal(view.fileIndex('missing.md'), -1);
  assert.deepEqual(view.rangeBetween('A.md', 'C.md'), ['C.md', 'D.md', 'A.md']);
  assert.deepEqual(view.rangeBetween('missing.md', 'B.md'), ['B.md']);
  assert.deepEqual(view.rangeBetween('B.md', 'missing.md'), []);
  const header = view.offsets[2] - 50;
  assert.ok(header > 0);
  assert.deepEqual(view.offsets, [0, 50, 50 + header, 100 + header, 150 + header, 150 + 2 * header]);
  assert.equal(view.spacer.style.height, (200 + 2 * header) + 'px');
  view.s.groupBy = 'none';
  view.refreshList(true);
  assert.equal(view.entryIndex.size, 4);
  assert.equal(view.fileIndex('A.md'), 1);
  assert.deepEqual(view.offsets, [0, 50, 100, 150]);
  assert.deepEqual(view.paths, ['B.md', 'A.md', 'C.md', 'D.md']);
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
  plugin.settingTab = { update() {} };
  plugin.loadData = async () => ({ pinned: ['Work/Sub/A.md', 'Work/B.md', 'Workshop/C.md'] });
  await plugin.onExternalSettingsChange();
  plugin.remapPins('Work', 'New');
  plugin.remapPins('New/B.md', 'B.md');
  assert.deepEqual(plugin.settings.pinned, ['New/Sub/A.md', 'B.md', 'Workshop/C.md']);
  plugin.remapPins('New', null);
  plugin.remapPins('B.md', null);
  assert.deepEqual(plugin.settings.pinned, ['Workshop/C.md']);
});
