'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LynxPlugin, LynxView } = require('./load');

test('folder and tag icons treat inherited property names as ordinary names', async () => {
  const plugin = new LynxPlugin();
  plugin.loadData = async () => null;
  const settings = await plugin.readSettings();
  for (const icons of [settings.folderIcons, settings.tagIcons]) {
    assert.equal(icons.constructor, undefined);
    assert.equal(icons.__proto__, undefined);
    icons.constructor = 'star';
    icons.__proto__ = 'book';
  }
  plugin.loadData = async () => JSON.parse(JSON.stringify(settings));
  const saved = await plugin.readSettings();
  for (const icons of [saved.folderIcons, saved.tagIcons]) {
    assert.equal(icons.constructor, 'star');
    assert.equal(icons.__proto__, 'book');
    assert.equal(icons.toString, undefined);
  }
});

test('Notes starts collapsed unless restoring an existing Untagged selection', async () => {
  const plugin = new LynxPlugin();
  const data = { showNotes: false };
  plugin.loadData = async () => data;
  const settings = await plugin.readSettings();
  assert.equal(settings.notesExpanded, false);
  assert.equal('showNotes' in settings, false);
  data.selection = { type: 'untagged' };
  assert.equal((await plugin.readSettings()).notesExpanded, true);
  data.notesExpanded = false;
  assert.equal((await plugin.readSettings()).notesExpanded, false);
});

test('external settings refresh each view without saving or navigating away', async () => {
  const plugin = new LynxPlugin();
  let data = { selection: { type: 'folder', path: 'Work' }, expandedFolders: ['Work'], notesExpanded: true, navWidth: 250 };
  plugin.loadData = async () => structuredClone(data);
  plugin.settings = await plugin.readSettings();
  assert.equal(plugin.settings.unifiedSidebar, true);
  let saves = 0;
  plugin.saveData = async () => { saves++; };
  const renders = [];
  const leaves = [1, 2].map(() => {
    const view = Object.create(LynxView.prototype);
    view.plugin = plugin;
    view.refresh = () => renders.push([view.currentSortOrder(), !!view.needFullIndex]);
    return { view };
  });
  plugin.app = { workspace: { getLeavesOfType: () => leaves } };
  let tabs = 0, strips = 0;
  plugin.settingTab = { update() { tabs++; } };
  plugin.strips = { refreshAll() { strips++; } };

  data = { selection: { type: 'all' }, folderSortOrders: { Work: 'title-asc' }, showIcons: false, unifiedSidebar: false };
  await plugin.onExternalSettingsChange();
  assert.deepEqual(renders, [['title-asc', false], ['title-asc', false]]);
  assert.equal(plugin.settings.navWidth, 250);
  assert.equal(plugin.settings.notesExpanded, true);
  assert.deepEqual(plugin.settings.expandedFolders, ['Work']);
  assert.equal(plugin.settings.showIcons, false);
  assert.equal(plugin.settings.unifiedSidebar, false);
  await plugin.onExternalSettingsChange();
  assert.equal(renders.length, 2);

  data = { hiddenFolders: ['Archive'] };
  await plugin.onExternalSettingsChange();
  assert.deepEqual(renders.slice(2), [['modified-desc', true], ['modified-desc', true]]);
  assert.equal(tabs, 2);
  assert.equal(strips, 2);
  assert.equal(saves, 0);
});

test('tag and Untagged overrides load from synced settings and reset when absent', async () => {
  const plugin = new LynxPlugin();
  plugin.loadData = async () => ({});
  plugin.settings = await plugin.readSettings();
  plugin.refreshSettings = () => {};
  plugin.settingTab = { update() {} };
  const view = Object.create(LynxView.prototype);
  view.plugin = plugin;
  const tag = { type: 'tag', key: 'work/sub' };
  const untagged = { type: 'untagged' };
  plugin.loadData = async () => ({ tagSortOrders: { 'work/sub': 'title-desc' }, untaggedSortOrder: 'created-asc' });
  await plugin.onExternalSettingsChange();
  assert.equal(view.sortOverride(tag), 'title-desc');
  assert.equal(view.sortOverride(untagged), 'created-asc');
  plugin.loadData = async () => ({});
  await plugin.onExternalSettingsChange();
  assert.equal(view.sortOverride(tag), null);
  assert.equal(view.sortOverride(untagged), null);
});
