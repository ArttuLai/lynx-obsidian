'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  retag, isTagOrChild, rewriteInlineTags, rewriteFrontmatterTags, frontmatterTagList, tagNameError, TagIndex, LynxView, obsidian,
} = require('./load');

// ---- helpers ----

/** Metadata-cache style inline tags for every #tag in `text`. */
function inlineTags(text) {
  return [...text.matchAll(/#[\w/-]+/g)].map((m) => ({
    tag: m[0],
    position: { start: { offset: m.index }, end: { offset: m.index + m[0].length } },
  }));
}
const rename = (key, to) => (t) => retag(t, key, to);

// ---- retag ----

test('retag renames the tag, nested tags and keeps the rest of the path', () => {
  assert.equal(retag('work', 'work', 'job'), 'job');
  assert.equal(retag('work/a/b', 'work', 'job'), 'job/a/b');
  assert.equal(retag('#Work/A', 'work', 'job'), 'job/A');
});

test('retag leaves unrelated tags alone, including look-alike prefixes', () => {
  assert.equal(retag('workshop', 'work', 'job'), null);
  assert.equal(retag('home/work', 'work', 'job'), null);
});

test('retag with an empty path means delete', () => {
  assert.equal(retag('work/a', 'work', ''), '');
  assert.equal(isTagOrChild('Work/a', 'work'), true);
  assert.equal(isTagOrChild('workshop', 'work'), false);
});

// ---- inline tags ----

test('rewriteInlineTags renames every occurrence, back to front', () => {
  const text = 'a #work b #work/x c #other d #work';
  const out = rewriteInlineTags(text, inlineTags(text), rename('work', 'job'));
  assert.equal(out, 'a #job b #job/x c #other d #job');
});

test('rewriteInlineTags on delete keeps the word, drops the #', () => {
  const text = 'ship it #work today';
  assert.equal(rewriteInlineTags(text, inlineTags(text), rename('work', '')), 'ship it work today');
});

test('rewriteInlineTags skips a tag when the text moved since indexing', () => {
  const stale = inlineTags('#work');
  assert.equal(rewriteInlineTags('x #work', stale, rename('work', 'job')), 'x #work');
});

test('rewriteInlineTags with no cached tags returns the text unchanged', () => {
  assert.equal(rewriteInlineTags('#work', undefined, rename('work', 'job')), '#work');
});

// ---- frontmatter ----

test('frontmatterTagList accepts lists, comma or space strings, and strips #', () => {
  assert.deepEqual(frontmatterTagList(['#a', 'b']), ['a', 'b']);
  assert.deepEqual(frontmatterTagList('a, #b  c'), ['a', 'b', 'c']);
  assert.deepEqual(frontmatterTagList(undefined), []);
});

test('rewriteFrontmatterTags renames in tags and tag, merges duplicates', () => {
  const fm = { tags: ['work', 'job', 'x'], tag: 'work/a' };
  assert.equal(rewriteFrontmatterTags(fm, rename('work', 'job')), true);
  assert.deepEqual(fm, { tags: ['job', 'x'], tag: ['job/a'] });
});

test('rewriteFrontmatterTags deletes a field that ends up empty', () => {
  const fm = { tags: ['work'], title: 't' };
  assert.equal(rewriteFrontmatterTags(fm, rename('work', '')), true);
  assert.deepEqual(fm, { title: 't' });
});

test('rewriteFrontmatterTags reports no change when nothing matched', () => {
  const fm = { tags: ['x'] };
  assert.equal(rewriteFrontmatterTags(fm, rename('work', 'job')), false);
  assert.deepEqual(fm, { tags: ['x'] });
});

test('tagNameError', () => {
  assert.equal(tagNameError('ok/fine'), null);
  assert.match(tagNameError(''), /Enter/);
  assert.match(tagNameError('a b'), /spaces/);
  assert.match(tagNameError('a//b'), /empty/);
  assert.match(tagNameError('2024'), /non-number/);
});

// ---- retagNotes across notes (LynxView method, with a fake vault) ----

/** A fake app holding notes in memory, with just the calls retagNotes makes. */
function vaultOf(notes) {
  const files = new Map();
  const caches = new Map();
  for (const [path, { text, fm }] of Object.entries(notes)) {
    files.set(path, { path, extension: 'md', stat: { mtime: 1, ctime: 1 }, text, fm: structuredClone(fm || {}) });
    caches.set(path, { tags: inlineTags(text), frontmatter: structuredClone(fm || {}) });
  }
  const app = {
    metadataCache: { getFileCache: (f) => caches.get(f.path) },
    vault: { process: async (f, fn) => { f.text = fn(f.text); } },
    fileManager: { processFrontMatter: async (f, fn) => { fn(f.fm); } },
  };
  const view = Object.create(LynxView.prototype);
  view.app = app;
  view.index = { pathsUnder: () => [...files.keys()] };
  view.filesAt = (paths) => paths.map((p) => files.get(p));
  return { view, files, caches };
}

test('retagNotes rewrites inline and frontmatter tags across notes', async () => {
  const { view, files } = vaultOf({
    'a.md': { text: 'one #work', fm: { tags: ['work'] } },
    'b.md': { text: 'two #work/x and #keep' },
    'c.md': { text: 'nothing here' },
  });
  const summary = await view.retagNotes({}, rename('work', 'job'));
  assert.equal(files.get('a.md').text, 'one #job');
  assert.deepEqual(files.get('a.md').fm.tags, ['job']);
  assert.equal(files.get('b.md').text, 'two #job/x and #keep');
  assert.equal(files.get('c.md').text, 'nothing here');
  assert.equal(summary, '2 notes');
});

test('retagNotes counts a failing note and carries on', async () => {
  const { view, files } = vaultOf({
    'a.md': { text: '#work' },
    'b.md': { text: '#work' },
  });
  const original = view.app.vault.process;
  view.app.vault.process = async (f, fn) => { if (f.path === 'a.md') throw new Error('locked'); return original(f, fn); };
  const err = console.error;
  console.error = () => {};
  try {
    const summary = await view.retagNotes({}, rename('work', 'job'));
    assert.match(summary, /1 failed/);
  } finally { console.error = err; }
  assert.equal(files.get('b.md').text, '#job');
});

test('retagNotes counts only actual frontmatter edits when deleting tags', async () => {
  const { view, files } = vaultOf({
    'a.md': { text: '', fm: { tags: ['work'] } },
    'b.md': { text: '', fm: { tags: ['work'] } },
  });
  files.get('b.md').fm.tags = ['other'];
  const summary = await view.retagNotes({}, (tag) => retag(tag, 'work', ''));
  assert.equal(summary, '1 note');
  assert.deepEqual(files.get('a.md').fm, {});
  assert.deepEqual(files.get('b.md').fm.tags, ['other']);
});

test('retagNotes does not count a note whose only tag was skipped as stale', async () => {
  const { view, files, caches } = vaultOf({ 'a.md': { text: 'x #work' } });
  files.get('a.md').text = 'xx #work'; // edited after the cache was built: offsets are off by one
  caches.get('a.md').tags = inlineTags('x #work');
  const summary = await view.retagNotes({}, rename('work', 'job'));
  assert.equal(files.get('a.md').text, 'xx #work');
  assert.match(summary, /^0 notes/);
});

void obsidian;

test('tag merges wait for confirmation and count each source note once', async (t) => {
  const view = Object.create(LynxView.prototype);
  view.index = new TagIndex();
  const work = view.index.ensure('Work');
  work.files.add('one.md');
  const child = view.index.ensure('Work/UI');
  child.files.add('one.md');
  child.files.add('two.md');
  view.index.ensure('Work/Other');
  view.index.ensure('Projects/ui').files.add('three.md');
  const calls = [];
  view.renameTag = (node, path) => calls.push(path);
  const open = t.mock.method(obsidian.Modal.prototype, 'open');

  view.checkTagMerge(work, 'projects');
  const dialog = open.mock.calls[0].this;
  assert.equal(calls.length, 0);
  assert.match(dialog.text, /2 notes/);
  assert.deepEqual([...dialog.details], ['#Work → #Projects', '#Work/UI → #Projects/ui']);
  await dialog.onConfirm();
  assert.deepEqual(calls, ['projects']);

  view.checkTagMerge(work, 'WORK');
  view.checkTagMerge(work, 'New');
  assert.equal(open.mock.callCount(), 1);
  assert.deepEqual(calls, ['projects', 'WORK', 'New']);
});
