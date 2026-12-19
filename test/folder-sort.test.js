'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LynxView, obsidian } = require('./load');

function setup() {
  const view = Object.create(LynxView.prototype);
  const settings = {
    sortOrder: 'modified-desc', folderSortOrders: Object.create(null), folderIcons: {},
    tagSortOrders: Object.create(null), untaggedSortOrder: null, tagIcons: {}, expandedTags: [],
    expandedFolders: [], hiddenFolders: [],
  };
  view.plugin = { settings, saveSoon() {}, async applySettings() {} };
  return view;
}

test('All Notes and folder overrides are independent, with no inheritance by children or tags', () => {
  const view = setup();
  const s = view.s;
  s.folderSortOrders['/'] = 'title-desc';
  s.folderSortOrders.Work = 'created-asc';
  s.selection = { type: 'all' };
  assert.equal(view.currentSortOrder(), 'title-desc');
  s.selection = { type: 'folder', path: 'Work' };
  assert.equal(view.currentSortOrder(), 'created-asc');
  s.selection.path = 'Work/Projects';
  assert.equal(view.currentSortOrder(), 'modified-desc');
  s.selection = { type: 'tag', key: 'work' };
  assert.equal(view.currentSortOrder(), 'modified-desc');
});

test('moving and deleting folder trees updates both overrides without matching similar names', () => {
  const view = setup();
  const folder = Object.assign(new obsidian.TFolder(), { path: 'New' });
  view.s.folderIcons.Work = 'star';
  view.s.folderSortOrders['Work/Sub'] = 'title-asc';
  view.s.folderSortOrders.Workshop = 'title-desc';
  view.onRename(folder, 'Work');
  assert.equal(view.s.folderSortOrders['New/Sub'], 'title-asc');
  assert.equal(view.s.folderIcons.New, 'star');
  view.onDelete(folder);
  assert.deepEqual(Object.keys(view.s.folderSortOrders), ['Workshop']);
  assert.deepEqual(view.s.folderIcons, {});
});

test('renaming a folder saves each affected path even without icons or sort overrides', () => {
  for (const key of ['selection', 'expandedFolders', 'hiddenFolders']) {
    const view = setup();
    let saves = 0;
    view.plugin.saveSoon = () => saves++;
    view.plugin.settingTab = { update() {} };
    view.s[key] = key === 'selection' ? { type: 'folder', path: 'Work/Sub' } : ['Work/Sub'];
    const folder = Object.assign(new obsidian.TFolder(), { path: 'New' });
    view.onRename(folder, 'Other');
    assert.equal(saves, 0);
    view.onRename(folder, 'Work');
    assert.equal(saves, 1);
    assert.equal(key === 'selection' ? view.s.selection.path : view.s[key][0], 'New/Sub');
  }
});

test('icon menus apply choices to the latest settings and folder path', (t) => {
  const view = setup();
  const open = t.mock.method(obsidian.Modal.prototype, 'open');
  for (const setting of ['folderIcons', 'tagIcons']) {
    let path = 'work';
    view.s[setting][path] = 'star';
    const item = { setTitle() { return this; }, setIcon() { return this; }, onClick(fn) { this.click = fn; } };
    view.addIconItem({ addItem: (build) => build(item) }, setting, () => path);
    item.click();
    const picker = open.mock.calls.at(-1).this;
    assert.equal(picker.current, 'star');
    view.s[setting] = { other: 'book' };
    if (setting === 'folderIcons') path = 'new';
    picker.onPick('heart');
    assert.deepEqual(view.s[setting], { other: 'book', [path]: 'heart' });
    picker.onPick(null);
    assert.deepEqual(view.s[setting], { other: 'book' });
  }
});

function menuChoices(view, selection) {
  const choices = [];
  const menu = {
    addItem(build) {
      const item = {
        setTitle(title) { this.title = title; return this; },
        setChecked(checked) { this.checked = checked; return this; },
        onClick(fn) { this.click = fn; return this; },
      };
      build(item);
      choices.push(item);
    },
    addSeparator() {},
  };
  view.fillSortMenu(menu, selection);
  return choices;
}

test('sort menu checks one choice, distinguishes an explicit global match and resets to Default', async () => {
  const view = setup();
  let choices;
  const open = () => {
    choices = menuChoices(view, view.s.selection);
    assert.equal(choices.length, 7);
    return choices.filter((item) => item.checked).map((item) => item.title);
  };
  view.s.selection = { type: 'all' };
  assert.deepEqual(open(), ['Default (Modified time, new to old)']);
  await choices[3].click();
  view.s.sortOrder = 'title-asc';
  assert.deepEqual(open(), ['Modified time (new to old)']);
  assert.equal(view.currentSortOrder(), 'modified-desc');
  await choices[0].click();
  assert.equal(view.currentSortOrder(), 'title-asc');
  assert.deepEqual(open(), ['Default (File name, A to Z)']);
});

test('each menu choice sorts folder notes by the requested field and direction', async () => {
  const view = setup();
  const files = ['A', 'B', 'C'].map((basename, i) => Object.assign(new obsidian.TFile(), {
    basename, extension: 'md', stat: { mtime: [2, 1, 3][i], ctime: [1, 3, 2][i] },
  }));
  const folder = Object.assign(new obsidian.TFolder(), { path: 'Work', children: files, isRoot: () => false });
  view.app = { vault: { getAbstractFileByPath: () => folder } };
  view.s.selection = { type: 'folder', path: folder.path };
  const expected = ['ABC', 'CBA', 'CAB', 'BAC', 'BCA', 'ACB'];
  for (const [i, order] of expected.entries()) {
    await menuChoices(view, view.s.selection)[i + 1].click();
    assert.equal(view.computeItems(view.currentSortOrder()).map((f) => f.basename).join(''), order);
  }
});

test('desktop nests Sort by, while mobile and older clients use a separate menu', () => {
  const view = setup();
  const submenu = {};
  view.fillSortMenu = (menu) => assert.equal(menu, submenu);
  for (const [mobile, supported] of [[false, true], [true, true], [false, false]]) {
    const item = {
      setIcon() { return this; },
      setTitle(title) { this.title = title; return this; },
      onClick(fn) { this.click = fn; },
    };
    if (supported) item.setSubmenu = () => { item.nested = true; return submenu; };
    const previous = obsidian.Platform.isMobile;
    try {
      obsidian.Platform.isMobile = mobile;
      view.addSortItem({ addItem: (build) => build(item) }, {}, {});
    } finally {
      obsidian.Platform.isMobile = previous;
    }
    const nested = !mobile && supported;
    assert.equal(item.title, nested ? 'Sort by' : 'Sort by…');
    assert.equal(!!item.nested, nested);
    assert.equal(!!item.click, !nested);
  }
});

test('tags, nested tags, Untagged and similarly named folders sort independently', async () => {
  const view = setup();
  const s = view.s;
  const parent = { type: 'tag', key: 'work' };
  const child = { type: 'tag', key: 'work/meetings' };
  const untagged = { type: 'untagged' };
  s.selection = child;
  await menuChoices(view, parent)[1].click();
  assert.equal(view.currentSortOrder(), s.sortOrder);
  await menuChoices(view, child)[6].click();
  await menuChoices(view, untagged)[2].click();
  assert.equal(view.currentSortOrder(), 'created-asc');
  assert.equal(view.sortOverride(parent), 'title-asc');
  assert.equal(view.sortOverride(untagged), 'title-desc');
  assert.equal(view.sortOverride({ type: 'tag', key: 'untagged' }), null);
  assert.equal(view.sortOverride({ type: 'folder', path: 'work' }), null);
  for (const sel of [child, parent, untagged]) {
    const choices = menuChoices(view, sel);
    assert.equal(choices.filter((choice) => choice.checked).length, 1);
    await choices[0].click();
    assert.equal(view.sortOverride(sel), null);
  }
});

test('renaming and deleting tags carries nested preferences and preserves merge destinations', async () => {
  const view = setup();
  view.retagNotes = async () => '1 note';
  const s = view.s;
  Object.assign(s.tagSortOrders, { work: 'title-asc', 'work/sub': 'created-desc', new: 'title-desc', workshop: 'created-asc' });
  s.tagIcons.work = 'star';
  await view.renameTag({ key: 'work', path: 'Work' }, 'New');
  assert.equal(s.tagSortOrders.new, 'title-desc');
  assert.equal(s.tagSortOrders['new/sub'], 'created-desc');
  assert.equal(s.tagIcons.new, 'star');
  await view.deleteTag({ key: 'new', path: 'New' });
  assert.deepEqual(Object.keys(s.tagSortOrders), ['workshop']);
  assert.deepEqual(s.tagIcons, {});
});
