'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LynxView } = require('./load');

function makeWindow() {
  return {
    document: { adoptedStyleSheets: [] },
    CSSStyleSheet: class {
      replaceSync(css) { this.css = css; }
    },
  };
}

test('sidebar overrides follow window moves and unload without removing other sheets', () => {
  const view = Object.create(LynxView.prototype);
  const main = makeWindow();
  const popup = makeWindow();
  const other = new main.CSSStyleSheet();
  main.document.adoptedStyleSheets.push(other);
  const cleanup = [];
  view.register = (fn) => cleanup.push(fn);
  let move;
  view.contentEl = {
    win: main,
    onWindowMigrated(fn) { move = fn; return () => { move = null; }; },
  };
  const css = '.lynx-local-view { color: red; }';
  view.attachAltStyles(css);
  assert.equal(main.document.adoptedStyleSheets[1].css, css);
  move(popup);
  assert.deepEqual(main.document.adoptedStyleSheets, [other]);
  const [sheet] = popup.document.adoptedStyleSheets;
  assert.ok(sheet instanceof popup.CSSStyleSheet);
  assert.equal(sheet.css, css);
  cleanup.forEach((fn) => fn());
  assert.equal(move, null);
  assert.deepEqual(popup.document.adoptedStyleSheets, []);
});
