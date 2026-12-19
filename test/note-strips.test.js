'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { NoteStrips } = require('./load');

test('editor strips skip disabled features and update when toggled', () => {
  const settings = { editorTags: true, editorLinks: false, tagIcons: {} };
  let reads = 0;
  const metadataCache = {
    getFileCache() { reads++; return {}; },
    get resolvedLinks() {
      assert.ok(settings.editorLinks, 'unexpected backlink scan');
      return { 'Other.md': { 'Note.md': 1 } };
    },
  };
  const strips = new NoteStrips({ settings, app: { metadataCache } });
  const view = { file: { path: 'Note.md' }, contentEl: { querySelector: () => null } };
  strips.createStrip = () => ({});
  const draws = [];
  strips.fill = (_, __, data) => draws.push(data);
  strips.render(view);
  assert.equal(reads, 1);
  assert.equal(draws.at(-1).inCount, 0);
  settings.tagIcons.unrelated = 'star';
  strips.render(view);
  assert.equal(draws.length, 2); // initial source and preview only

  settings.editorTags = false;
  settings.editorLinks = true;
  reads = 0;
  strips.render(view);
  assert.equal(reads, 1); // outgoing links only
  assert.equal(draws.at(-1).inCount, 1);
  settings.editorTags = true;
  strips.render(view);
  assert.equal(draws.length, 6); // show Add tag even on an untagged note
  settings.editorLinks = false;
  strips.render(view);
  assert.equal(draws.at(-1).inCount, 0);
});
