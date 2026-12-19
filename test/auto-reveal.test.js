'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LynxView, obsidian } = require('./load');

function setup() {
  const root = { isRoot: () => true };
  const projects = { path: 'Projects', parent: root, isRoot: () => false };
  const parent = { path: 'Projects/Work', parent: projects, isRoot: () => false };
  const file = { path: 'Projects/Work/Plan.md', parent, extension: 'md' };
  const view = Object.create(LynxView.prototype);
  const settings = { autoReveal: true, showFolders: true, showNotes: true, selection: { type: 'tag', key: 'work' },
    expandedFolders: ['Other'] };
  view.plugin = { settings, isHidden: () => false, saveSoon() {} };
  view.app = { workspace: { layoutReady: true, getActiveFile: () => file } };
  view.contentEl = { isShown: () => true };
  view.entryIndex = new Map();
  view.picked = new Set();
  view.listScroll = { scrollTop: 50 };
  view.navEl = {
    scrollTop: 0,
    getBoundingClientRect: () => ({ top: 0, bottom: 100 }),
    querySelector: () => ({ getBoundingClientRect: () => ({ top: 110, bottom: 134 }) }),
  };
  view.renderNav = () => {};
  view.renderRows = () => {};
  view.refreshList = () => view.entryIndex.set(file.path, 7);
  view.ensureVisible = (index) => { view.scrolledTo = index; };
  return { view, file, settings, root };
}

test('outside the collection, reveal the parent and scroll both lists without collapsing siblings', () => {
  const { view, file, settings } = setup();
  view.onFileOpen(file);
  assert.deepEqual(settings.selection, { type: 'folder', path: file.parent.path });
  assert.deepEqual(settings.expandedFolders, ['Other', 'Projects']);
  assert.equal(view.navEl.scrollTop, 34);
  assert.equal(view.scrolledTo, 7);
  assert.equal(view.activePath, file.path);
});

test('revealing a selected nested tag opens its ancestors without resetting the list', () => {
  const { view, settings } = setup();
  const key = 'work/projects/active';
  settings.selection = { key, type: 'tag' };
  settings.showNavTags = false;
  settings.expandedTags = ['other', 'work'];
  view.index = { tagMap: new Map([[key, {}]]) };
  let renders = 0;
  view.renderNav = () => renders++;
  view.refreshList = () => assert.fail('same collection');
  view.revealTag(key);
  view.revealTag(key);
  assert.equal(settings.showNavTags, true);
  assert.deepEqual(settings.expandedTags, ['other', 'work', 'work/projects']);
  assert.equal(view.listScroll.scrollTop, 50);
  assert.equal(renders, 1);
});

test('existing collection members stay selected, even when their rows are offscreen', () => {
  for (const type of ['tag', 'untagged', 'folder', 'all']) {
    const { view, file, settings } = setup();
    settings.selection = { type };
    view.entryIndex.set(file.path, 100);
    view.onFileOpen(file);
    assert.equal(settings.selection.type, type);
    assert.equal(view.scrolledTo, 100);
    assert.equal(view.activePath, file.path);
  }
});

test('Notes stays selected even before indexing, but manual reveal still opens the folder', () => {
  const { view, file, settings } = setup();
  settings.selection = { type: 'all' };
  view.onFileOpen(file);
  assert.equal(settings.selection.type, 'all');
  view.reveal(file);
  assert.equal(settings.selection.path, file.parent.path);
});

test('vault-root notes reveal Notes', () => {
  const { view, file, settings, root } = setup();
  file.parent = root;
  file.path = 'Plan.md';
  view.onFileOpen(file);
  assert.deepEqual(settings.selection, { type: 'all' });
});

test('automatic reveal respects visibility, settings, startup, background opens and new notes', () => {
  for (const configure of [
    (v) => { v.s.autoReveal = false; },
    (v) => { v.s.showFolders = false; },
    (v) => { v.plugin.isHidden = () => true; },
    (v) => { v.contentEl.isShown = () => false; },
    (v) => { v.app.workspace.layoutReady = false; },
    (v) => { v.app.workspace.getActiveFile = () => null; },
    (v, file) => { v.creatingNote = file; },
  ]) {
    const { view, file, settings } = setup();
    configure(view, file);
    view.onFileOpen(file);
    assert.equal(settings.selection.type, 'tag');
  }
});

function mobileDrawer(t) {
  const { view, file, settings } = setup();
  const previous = obsidian.Platform.isMobile;
  obsidian.Platform.isMobile = true;
  t.after(() => { obsidian.Platform.isMobile = previous; });
  const drawer = { collapsed: true };
  view.leaf = { getRoot: () => drawer };
  view.contentEl.isShown = () => !drawer.collapsed;
  const row = view.navEl.querySelector();
  view.navEl.querySelector = () => drawer.collapsed ? null : row;
  view.listScroll.clientHeight = 0;
  view.geo = { rowH: 50 };
  view.spacer = { offsetTop: 0 };
  view.offsets = Array.from({ length: 101 }, (_, i) => i * 50);
  delete view.ensureVisible;
  return { view, file, settings, drawer };
}

test('a closed mobile drawer follows a different folder without opening', (t) => {
  const { view, file, settings, drawer } = mobileDrawer(t);
  settings.selection = { type: 'folder', path: 'Other' };
  view.onFileOpen(file);
  assert.equal(settings.selection.path, file.parent.path);
  assert.equal(drawer.collapsed, true);
  assert.equal(view.listScroll.scrollTop, 0);
  drawer.collapsed = false;
  view.listScroll.clientHeight = 200;
  view.finishMobileReveal();
  assert.equal(view.listScroll.scrollTop, 200);
  assert.equal(view.navEl.scrollTop, 34);
});

test('Notes scrolls to the latest note once after the mobile drawer has height', (t) => {
  const { view, file, settings, drawer } = mobileDrawer(t);
  settings.selection = { type: 'all' };
  view.entryIndex.set(file.path, 7);
  view.onFileOpen(file);
  const next = { ...file, path: 'Next.md' };
  view.app.workspace.getActiveFile = () => next;
  view.entryIndex.set(next.path, 100);
  view.onFileOpen(next);
  drawer.collapsed = false;
  view.finishMobileReveal();
  assert.equal(view.listScroll.scrollTop, 50);
  view.listScroll.clientHeight = 200;
  view.finishMobileReveal();
  assert.equal(settings.selection.type, 'all');
  assert.equal(view.listScroll.scrollTop, 4850);
  view.listScroll.scrollTop = 500;
  view.finishMobileReveal();
  assert.equal(view.listScroll.scrollTop, 500);
});

test('mobile does not switch collections when another drawer tab is visible', (t) => {
  const { view, file, settings, drawer } = mobileDrawer(t);
  drawer.collapsed = false;
  view.contentEl.isShown = () => false;
  view.onFileOpen(file);
  assert.equal(settings.selection.type, 'tag');
  assert.equal(view.pendingReveal, null);
});
