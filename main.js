'use strict';

/*
 * Lynx — a lean two-pane navigator for Obsidian.
 * Folders above tags on the left; uniform-height note rows on the right.
 * Plain JS, no build step: Obsidian loads this file directly.
 */

const obsidian = require('obsidian');
const {
  Plugin, ItemView, PluginSettingTab, SuggestModal, Modal, Menu, Notice, Platform,
  TFile, TFolder, MarkdownView, Keymap, getAllTags, getLinkpath, setIcon, normalizePath, debounce,
} = obsidian;

// ======================================================================
// Configuration
// ======================================================================

const VIEW_TYPE = 'lynx-view';
const VIEW_ICON = 'cat';
const FOLDER_ICON = 'folder';
const DEFAULT_TAG_ICON = 'tag';
const DRAG_MIME = 'application/x-lynx-path';
const MIN_LIST_WIDTH = 200;   // narrower than nav + this, and the panes stack (one at a time)
const MIN_NAV_WIDTH = 100;
const MAX_PREVIEWS = 2000;    // preview texts kept in memory (~1 KB each)
const MAX_THUMBNAILS = 400;   // shrunken thumbnails kept in memory (~10 KB each)

// Row geometry in px. Reaches the CSS as variables (see applyGeometry),
// so the JS height math and the stylesheet can't drift apart.
const G = Platform.isPhone
  ? {
    pad: 13, compactPad: 9, gap: 5, border: 1, maxThumb: 84, groupH: 40,
    titleSize: 15, titleLH: 20, previewSize: 13, previewLH: 18, tagsSize: 12, tagsH: 16, tagIcon: 13,
  }
  : {
    pad: 12, compactPad: 7, gap: 3, border: 1, maxThumb: 72, groupH: 34,
    titleSize: 13, titleLH: 18, previewSize: 12, previewLH: 17, tagsSize: 11, tagsH: 16, tagIcon: 12,
  };

// Notes list density presets: what each row shows
const DENSITY = {
  comfortable: { titleLines: 1, previewLines: 2, showTags: true, showImages: true },
  cozy: { titleLines: 1, previewLines: 1, showTags: true, showImages: false },
  compact: { titleLines: 1, previewLines: 0, showTags: false, showImages: false },
};
const DENSITY_OPTIONS = { comfortable: 'Comfortable', cozy: 'Cozy', compact: 'Compact' };
const layoutOf = (s) => DENSITY[s.density] || DENSITY.comfortable;

const DEFAULT_SETTINGS = {
  // Navigation
  showSearch: true,
  unifiedSidebar: true,
  showFolders: true,
  showNavTags: true,
  showCarets: true,
  showIcons: true,
  autoReveal: true,
  // Notes list
  density: 'comfortable',
  sortOrder: 'modified-desc',
  groupBy: 'none',
  // Editor
  editorTags: true,      // tags above the note title
  editorLinks: true,     // links count above the note title
  editorProps: false,    // show the properties block (hidden by default)
  // State
  navWidth: 180,
  pinned: [],            // vault-relative paths, shared across lists
  tagIcons: {},          // lowercased tag path (no '#') -> icon id
  tagSortOrders: {},     // lowercased tag path -> sort key
  untaggedSortOrder: null,
  folderSortOrders: {},  // folder path -> sort key, "/" for Notes
  folderIcons: {},       // folder path -> icon id
  notesExpanded: false,
  expandedFolders: [],
  expandedTags: [],
  hiddenFolders: [],     // folder paths Lynx ignores, subfolders included
  selection: null,       // {type:'all'} | {type:'folder', path} | {type:'tag', key} | {type:'untagged'}
};

const SORT_OPTIONS = {
  'modified-desc': 'Modified (newest first)',
  'modified-asc': 'Modified (oldest first)',
  'created-desc': 'Created (newest first)',
  'created-asc': 'Created (oldest first)',
  'title-asc': 'Title (A–Z)',
  'title-desc': 'Title (Z–A)',
};

const SORT_GROUPS = [
  ['File name', { 'title-asc': 'A to Z', 'title-desc': 'Z to A' }],
  ['Modified time', { 'modified-desc': 'new to old', 'modified-asc': 'old to new' }],
  ['Created time', { 'created-desc': 'new to old', 'created-asc': 'old to new' }],
];

const GROUP_OPTIONS = { none: 'None', date: 'Date', folder: 'Folder' };

// ======================================================================
// Small helpers
// ======================================================================

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const DAY = 86400000;

/** Get from a Map and mark as most recently used (Maps keep insertion order). */
function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const value = map.get(key);
  map.delete(key);
  map.set(key, value);
  return value;
}

/** Set as most recently used; evict the oldest entries past max (onEvict gets each value). */
function lruSet(map, key, value, max, onEvict) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    onEvict?.(map.get(oldest), oldest);
    map.delete(oldest);
  }
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/** Advance modified time slightly for timestamp-based sync, without moving old notes to today. */
function keepDates(file) {
  const { mtime, ctime } = file.stat;
  return { mtime: Math.max(mtime, Math.min(mtime + 2000, Date.now())), ctime };
}

/** "1 note", "3 notes". */
function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Add a menu item: title, icon, click handler. */
function addMenuItem(menu, title, icon, onClick) {
  return menu.addItem((i) => i.setTitle(title).setIcon(icon).onClick(onClick));
}

/** Log an error and tell the user briefly. */
function reportError(message, err) {
  console.error(`Lynx: ${message}`, err);
  new Notice(`${message}: ${err?.message ?? err}`);
}

// ======================================================================
// Files
// ======================================================================

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'm4a', 'flac', 'ogg', 'oga', 'opus', '3gp']);
const VIDEO_EXTS = new Set(['mp4', 'webm', 'ogv', 'mov', 'mkv']);
// Raster formats worth shrinking. SVG is already small; GIF would lose animation.
const SCALABLE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'avif', 'bmp']);

const KIND_ICONS = {
  image: 'image', audio: 'audio-lines', video: 'film', pdf: 'file-text',
  canvas: 'layout-dashboard', base: 'table', other: 'file',
};

/** Broad kind of a file, for its row's icon and label. */
function fileKind(ext) {
  ext = ext.toLowerCase();
  if (ext === 'md') return 'note';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (ext === 'pdf' || ext === 'canvas' || ext === 'base') return ext;
  return 'other';
}

/** Whether a path is a hidden folder or inside one. */
function isHiddenPath(hidden, path) {
  return hidden.some((h) => path === h || path.startsWith(`${h}/`));
}

function folderNameError(name) {
  if (!name) return 'Enter a folder name.';
  if (/[\\/:]/.test(name)) return 'Folder names can’t contain / \\ or :';
  return null;
}

function newFolderPath(parentPath, name) {
  return !parentPath || parentPath === '/' ? name : `${parentPath}/${name}`;
}

/** Parent folders read as open or stacked; a custom icon always wins. */
function folderIcon(custom, hasChildren, expanded) {
  return custom || (!hasChildren ? FOLDER_ICON : expanded ? 'folder-open' : 'folder-closed');
}

/** Parent tags show a stack when collapsed; a custom icon always wins. */
function tagIcon(custom, hasChildren, expanded) {
  return custom || (hasChildren && !expanded ? 'tags' : DEFAULT_TAG_ICON);
}

/** Files a folder lists: anything Obsidian (or a plugin) can open. */
function isListable(app, file) {
  if (fileKind(file.extension) !== 'other') return true;
  return app.viewRegistry?.isExtensionRegistered?.(file.extension.toLowerCase()) ?? false;
}

/** Plain-text preview: no frontmatter, code, headings, embeds or markdown syntax. */
function extractPreview(text, cache) {
  const fmEnd = cache?.frontmatterPosition?.end?.offset;
  if (typeof fmEnd === 'number') text = text.slice(fmEnd);
  return text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/~~~[\s\S]*?(~~~|$)/g, ' ')
    .replace(/%%[\s\S]*?(%%|$)/g, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/^\s{0,3}#{1,6}\s.*$/gm, ' ')
    .replace(/^\s*>\s*\[![^\]]*\][+-]?.*$/gm, ' ')
    .replace(/!\[\[[^\]]*\]\]/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[\[[^\]|]*\|([^\]]*)\]\]/g, '$1')
    .replace(/\[\[([^\]#|]*)[^\]]*\]\]/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[.\]\s+)?/gm, '')
    .replace(/^\s*[-*_]{3,}\s*$/gm, ' ')
    .replace(/\*\*|__|~~|==|`/g, '')
    .replace(/(^|[\s(])[*_](\S(?:.*?\S)?)[*_](?=[\s).,!?:;]|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}

/**
 * Image to show for a row: the file itself if it's an image, else a note's first
 * embedded image. {src} for web images, {src, file} for vault images, or null.
 */
function thumbnailFor(app, file) {
  if (fileKind(file.extension) === 'image') return { src: app.vault.getResourcePath(file), file };
  if (file.extension !== 'md') return null;
  for (const e of app.metadataCache.getFileCache(file)?.embeds ?? []) {
    const link = e.link || '';
    if (/^https?:\/\//i.test(link)) {
      if (IMAGE_EXTS.has(link.split(/[?#]/)[0].split('.').pop().toLowerCase())) return { src: link };
      continue;
    }
    const dest = app.metadataCache.getFirstLinkpathDest(link.split('#')[0], file.path);
    if (dest && IMAGE_EXTS.has(dest.extension.toLowerCase())) {
      return { src: app.vault.getResourcePath(dest), file: dest };
    }
  }
  return null;
}

// ======================================================================
// Tags
// ======================================================================

/** Unique tags on a file, original casing, without '#', alphabetical by the name shown (the last part). */
function fileTags(app, file) {
  const cache = app.metadataCache.getFileCache(file);
  if (!cache) return [];
  const seen = new Set();
  const out = [];
  for (const t of getAllTags(cache) || []) {
    const name = t.replace(/^#/, '');
    const k = name.toLowerCase();
    if (!seen.has(k)) { seen.add(k); out.push(name); }
  }
  const leaf = (t) => t.slice(t.lastIndexOf('/') + 1);
  return out.sort((a, b) => collator.compare(leaf(a), leaf(b)) || collator.compare(a, b));
}

/** A frontmatter tags value (list, or comma/space-separated string) as a list of bare tags. */
function frontmatterTagList(value) {
  if (value == null) return [];
  const list = Array.isArray(value) ? value : String(value).split(/[,\s]+/).filter(Boolean);
  return list.map((t) => String(t).replace(/^#/, ''));
}

/** Add a tag to notes in frontmatter; one notice sums it up. */
async function addTagTo(app, files, tagPath, quiet = false) {
  const key = tagPath.toLowerCase();
  const notes = files.filter((f) => f.extension === 'md');
  if (!notes.length) { new Notice('Only Markdown notes can be tagged.'); return; }
  const todo = notes.filter((f) => !fileTags(app, f).some((t) => t.toLowerCase() === key));
  if (!todo.length) {
    new Notice(notes.length === 1 ? `${notes[0].basename} already has #${tagPath}` : `All already have #${tagPath}`);
    return;
  }
  let tagged = 0;
  for (const file of todo) {
    try {
      await app.fileManager.processFrontMatter(file, (fm) => {
        const tags = frontmatterTagList(fm.tags ?? fm.tag);
        delete fm.tag;
        fm.tags = [...tags, tagPath];
      }, keepDates(file));
      tagged++;
    } catch (err) {
      reportError(`Couldn't tag ${file.basename}`, err);
    }
  }
  if (tagged && !quiet) new Notice(`Tagged ${tagged === 1 && todo.length === 1 ? todo[0].basename : plural(tagged, 'note')} → #${tagPath}`);
}

/** Is this tag in the note's frontmatter (rather than only inline in the text)? */
function hasFrontmatterTag(app, file, tag) {
  const fm = app.metadataCache.getFileCache(file)?.frontmatter;
  const key = tag.toLowerCase();
  return frontmatterTagList(fm?.tags ?? fm?.tag).some((t) => t.toLowerCase() === key);
}

/** Remove a tag from a note's frontmatter. */
async function removeFrontmatterTag(app, file, tag) {
  const key = tag.toLowerCase();
  try {
    await app.fileManager.processFrontMatter(file, (fm) => {
      const tags = frontmatterTagList(fm.tags ?? fm.tag).filter((t) => t.toLowerCase() !== key);
      delete fm.tag;
      if (tags.length) fm.tags = tags; else delete fm.tags;
    }, keepDates(file));
  } catch (err) {
    reportError(`Couldn't untag ${file.basename}`, err);
  }
}

/** Is `tag` the tag `key` or nested under it (case-insensitive)? */
function isTagOrChild(tag, key) {
  const lower = tag.replace(/^#/, '').toLowerCase();
  return lower === key || lower.startsWith(`${key}/`);
}

/**
 * Where `tag` goes when tag `key` (and everything nested under it) becomes `newPath`:
 * the new path, '' when `newPath` is '' (deleting), or null if `tag` isn't affected.
 */
function retag(tag, key, newPath) {
  if (!isTagOrChild(tag, key)) return null;
  return newPath && newPath + tag.replace(/^#/, '').slice(key.length);
}

/**
 * Rewrite inline #tags in `text` using the metadata cache's tag positions. `map` takes a
 * bare tag and returns its new path, '' to drop the # (the word stays), or null to leave it.
 */
function rewriteInlineTags(text, cacheTags, map) {
  const edits = (cacheTags || [])
    .map((t) => ({ t, next: map(t.tag.slice(1)) }))
    .filter((x) => x.next !== null)
    .sort((a, b) => b.t.position.start.offset - a.t.position.start.offset); // back to front
  for (const { t, next } of edits) {
    const { start, end } = t.position;
    if (text.slice(start.offset, end.offset) !== t.tag) continue; // file changed since indexing
    text = text.slice(0, start.offset) + (next ? `#${next}` : t.tag.slice(1)) + text.slice(end.offset);
  }
  return text;
}

/** Rewrite a frontmatter object's tags (tags or tag field) with `map` as above; '' drops a tag. Returns true if changed. */
function rewriteFrontmatterTags(fm, map) {
  let changed = false;
  for (const field of ['tags', 'tag']) {
    if (fm[field] == null) continue;
    const list = frontmatterTagList(fm[field]);
    const next = [...new Set(list.map((t) => map(t) ?? t).filter(Boolean))];
    if (next.length === list.length && next.every((t, i) => t === list[i])) continue;
    if (next.length) fm[field] = next; else delete fm[field];
    changed = true;
  }
  return changed;
}

/** Problem with a proposed tag path, or null. */
function tagNameError(v) {
  const bare = v.replace(/^#/, '');
  if (!bare) return 'Enter a tag name.';
  if (/[\s,#]/.test(bare)) return 'Tags can’t contain spaces, commas or #.';
  if (bare.split('/').some((p) => !p)) return 'Tags can’t have empty parts around “/”.';
  if (/^\d+$/.test(bare.split('/').pop())) return 'Tags need at least one non-number character.';
  return null;
}

/**
 * Tag tree plus the notes under each tag. Built once with a full scan, then
 * kept current by re-indexing only the notes that changed.
 * Node: {name, path, key, children: Map, files: Set<path>, parent, childKey}
 */
class TagIndex {
  constructor(app, isHidden) {
    this.app = app;
    this.isHidden = isHidden;
    this.clear();
  }

  clear() {
    this.tagRoot = { children: new Map(), parent: null };
    this.tagMap = new Map();   // lowercased tag path -> node
    this.untagged = new Set(); // note paths with no tags
    this.byFile = new Map();   // note path -> original tag spellings and their nodes
    this.treeVersion = 0;
  }

  rebuild() {
    this.clear();
    for (const f of this.app.vault.getMarkdownFiles()) this.indexFile(f);
  }

  update(paths) {
    for (const p of paths) {
      const f = this.app.vault.getAbstractFileByPath(p);
      if (f instanceof TFile && f.extension === 'md') this.indexFile(f);
      else this.remove(p);
    }
  }

  indexFile(file) {
    const { path } = file;
    if (this.isHidden(path)) return this.remove(path);
    const tags = fileTags(this.app, file);
    const previous = this.byFile.get(path);
    // Keep the nodes referenced by menus, even for a tag with just one note.
    if (previous?.length === tags.length && previous.every((t, i) => t.tag === tags[i])) return;
    if (!tags.length && this.untagged.has(path)) return;
    if (previous) this.remove(path, new Set(tags));
    else this.untagged.delete(path);
    if (!tags.length) { this.untagged.add(path); return; }
    const entries = [];
    for (const tag of tags) {
      const node = this.ensure(tag);
      if (!node) continue;
      node.files.add(path);
      entries.push({ tag, node });
    }
    this.byFile.set(path, entries);
  }

  remove(path, keepTags) {
    this.untagged.delete(path);
    const entries = this.byFile.get(path);
    if (!entries) return;
    this.byFile.delete(path);
    for (const { tag, node } of entries) {
      if (keepTags?.has(tag)) continue;
      node.files.delete(path);
      this.prune(node);
    }
  }

  /** Paths of notes tagged with this node's tag or any tag nested under it. */
  pathsUnder(node) {
    const paths = new Set();
    const collect = (n) => { n.files.forEach((p) => paths.add(p)); n.children.forEach(collect); };
    collect(node);
    return paths;
  }

  /** Child tags, alphabetically. */
  sortedChildren(node = this.tagRoot) {
    return [...node.children.values()].sort((a, b) => collator.compare(a.name, b.name));
  }

  /** Find or create the node for a tag path like "re/art"; null for an empty tag. */
  ensure(tag) {
    let node = this.tagRoot;
    let path = '';
    for (const part of tag.split('/').filter(Boolean)) {
      path = path ? `${path}/${part}` : part;
      const childKey = part.toLowerCase();
      let child = node.children.get(childKey);
      if (!child) {
        child = { name: part, path, key: path.toLowerCase(), children: new Map(), files: new Set(), parent: node, childKey };
        node.children.set(childKey, child);
        this.tagMap.set(child.key, child);
        this.treeVersion++;
      }
      node = child;
    }
    return node === this.tagRoot ? null : node;
  }

  /** Drop tags left with no notes and no child tags, walking up the tree. */
  prune(node) {
    while (node && node !== this.tagRoot && !node.files.size && !node.children.size) {
      node.parent.children.delete(node.childKey);
      this.tagMap.delete(node.key);
      this.treeVersion++;
      node = node.parent;
    }
  }
}

// ======================================================================
// List building
// ======================================================================

function rowGeometry(settings) {
  const s = layoutOf(settings);
  const content =
    G.titleLH * s.titleLines +
    (s.previewLines > 0 ? G.gap + G.previewLH * s.previewLines : 0) +
    (s.showTags ? G.gap + G.tagsH : 0);
  const compact = settings.density === 'compact';
  const pad = compact ? G.compactPad : G.pad;
  return {
    pad,
    rowH: pad * 2 + content + (compact ? 0 : G.border),
    thumb: Math.min(content, G.maxThumb),
  };
}

/**
 * Returns a function mapping a timestamp to its date bucket {key, label, rank}
 * (larger rank = newer). Boundaries are computed once per list, and month/year
 * buckets are memoized, so grouping costs a few comparisons per note.
 */
function makeDateGrouper(now = new Date()) {
  const thisYear = now.getFullYear();
  const today = new Date(thisYear, now.getMonth(), now.getDate()).getTime();
  const fixed = [
    { min: today, key: 'today', label: 'Today' },
    { min: today - DAY, key: 'yesterday', label: 'Yesterday' },
    { min: today - 7 * DAY, key: '7d', label: 'Previous 7 days' },
    { min: today - 30 * DAY, key: '30d', label: 'Previous 30 days' },
  ].map((b) => ({ ...b, rank: b.min }));
  const monthStarts = Array.from({ length: 12 }, (_, m) => new Date(thisYear, m, 1).getTime());
  const memo = new Map();
  return (ts) => {
    for (const b of fixed) if (ts >= b.min) return b;
    let k;
    if (ts >= monthStarts[0]) {
      let m = 11;
      while (ts < monthStarts[m]) m--;
      k = `m${m}`;
      if (!memo.has(k)) {
        const label = new Date(monthStarts[m]).toLocaleString(undefined, { month: 'long' });
        memo.set(k, { key: k, label, rank: monthStarts[m] });
      }
    } else {
      const y = new Date(ts).getFullYear();
      k = `y${y}`;
      if (!memo.has(k)) memo.set(k, { key: k, label: String(y), rank: new Date(y, 0, 1).getTime() });
    }
    return memo.get(k);
  };
}

/** Shared by full sorts and checks against a changed note's neighbors. */
function fileComparator(sortOrder) {
  const [field, dir] = sortOrder.split('-');
  const m = dir === 'asc' ? 1 : -1;
  const stat = field === 'created' ? 'ctime' : 'mtime';
  return (a, b) =>
    field === 'title' ? m * collator.compare(a.basename, b.basename) : m * (a.stat[stat] - b.stat[stat]);
}

/**
 * Turn a sorted file list into list entries, optionally with group headers.
 * Files keep their sort order inside each group.
 */
function buildEntries(files, groupBy, sortOrder, pinned) {
  if (!pinned.size) return groupEntries(files, groupBy, sortOrder);
  // Partition after sorting so each list keeps its own order within the pins.
  const top = [], rest = [];
  for (const file of files) {
    if (pinned.has(file.path)) top.push({ kind: 'file', key: file.path, file, pinned: true });
    else rest.push(file);
  }
  return top.concat(groupEntries(rest, groupBy, sortOrder));
}

function groupEntries(files, groupBy, sortOrder) {
  const plain = () => files.map((file) => ({ kind: 'file', key: file.path, file }));
  if (groupBy === 'none' || !files.length) return plain();

  const [field, dir] = sortOrder.split('-');
  const dateGroup = makeDateGrouper();
  const groups = new Map();
  for (const file of files) {
    let g;
    if (groupBy === 'date') {
      g = dateGroup(field === 'created' ? file.stat.ctime : file.stat.mtime);
    } else {
      const p = file.parent?.path ?? '/';
      g = { key: p, label: p === '/' ? 'Vault root' : p, rank: p };
    }
    if (!groups.has(g.key)) groups.set(g.key, { ...g, files: [] });
    groups.get(g.key).files.push(file);
  }

  const list = [...groups.values()];
  if (groupBy === 'date') {
    const oldestFirst = field !== 'title' && dir === 'asc';
    list.sort((a, b) => (oldestFirst ? a.rank - b.rank : b.rank - a.rank));
  } else {
    if (list.length === 1) return plain(); // one folder: a header adds nothing
    list.sort((a, b) => collator.compare(a.rank, b.rank));
  }

  const entries = [];
  for (const g of list) {
    entries.push({ kind: 'group', key: `group:${g.key}`, label: g.label });
    for (const file of g.files) entries.push({ kind: 'file', key: file.path, file, groupKey: g.key });
  }
  return entries;
}

// ======================================================================
// Thumbnails
// ======================================================================

const SKIPPED = Symbol('skipped');

/**
 * In-memory thumbnails: each vault image is decoded once, shrunk to the
 * thumbnail's pixel size, and kept as a small blob URL. The most recently used
 * MAX_THUMBNAILS are kept; older ones are freed.
 * A result of null means "use the original" (already small, or shrinking failed);
 * undefined means the work was skipped because no row needed it any more.
 */
class ThumbnailCache {
  constructor(app, concurrency = 2, max = MAX_THUMBNAILS) {
    this.app = app;
    this.concurrency = concurrency;
    this.max = max;
    this.ready = new Map();   // key -> blob URL | null, least recently used first
    this.pending = new Map(); // key -> {promise, wanted: [() => boolean]}
    this.latest = new Map();  // image path -> its newest key, to free stale URLs
    this.queue = [];
    this.active = 0;
  }

  key(file, px) {
    return `${file.path}|${file.stat.mtime}|${px}`;
  }

  /** Finished result for this size: URL, null, or undefined if not made yet. */
  peek(file, px) {
    return lruGet(this.ready, this.key(file, px));
  }

  /**
   * isWanted is checked when the job reaches the front of the queue: if no
   * caller still wants it (its row scrolled away), the decode is skipped.
   */
  load(file, px, isWanted = () => true) {
    const k = this.key(file, px);
    if (this.ready.has(k)) return Promise.resolve(lruGet(this.ready, k));
    const pending = this.pending.get(k);
    if (pending) { pending.wanted.push(isWanted); return pending.promise; }
    const entry = { wanted: [isWanted] };
    entry.promise = this.enqueue(() => (entry.wanted.some((w) => w()) ? this.make(file, px) : SKIPPED))
      .then((url) => {
        this.pending.delete(k);
        if (url === SKIPPED) return undefined;
        this.forgetOlder(file.path, k);
        lruSet(this.ready, k, url, this.max, (old) => { if (old) URL.revokeObjectURL(old); });
        return url;
      });
    this.pending.set(k, entry);
    return entry.promise;
  }

  /** Free the thumbnail made from an older version of this image. */
  forgetOlder(path, k) {
    const old = this.latest.get(path);
    if (old && old !== k) {
      const url = this.ready.get(old);
      if (url) URL.revokeObjectURL(url);
      this.ready.delete(old);
    }
    this.latest.set(path, k);
  }

  enqueue(task) {
    return new Promise((resolve) => {
      this.queue.push({ task, resolve });
      this.pump();
    });
  }

  pump() {
    while (this.active < this.concurrency && this.queue.length) {
      const { task, resolve } = this.queue.shift();
      this.active++;
      Promise.resolve()
        .then(task)
        .catch(() => null)
        .then((result) => {
          this.active--;
          resolve(result);
          this.pump();
        });
    }
  }

  async make(file, px) {
    const data = await this.app.vault.readBinary(file);
    const bitmap = await createImageBitmap(new Blob([data]));
    try {
      // Scale so the short side fills the square thumbnail (shown with object-fit: cover).
      const scale = px / Math.min(bitmap.width, bitmap.height);
      if (scale >= 1) return null;
      const canvas = activeDocument.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/webp', 0.85));
      return blob ? URL.createObjectURL(blob) : null;
    } finally {
      bitmap.close?.();
    }
  }

  clear() {
    for (const url of this.ready.values()) if (url) URL.revokeObjectURL(url);
    this.ready.clear();
    this.pending.clear();
    this.latest.clear();
    this.queue.length = 0;
  }
}

// ======================================================================
// Dialogs
// ======================================================================

/**
 * Every icon in a scrollable grid, with a search box on top. Icons draw only
 * as they scroll into view, so opening it stays quick. When the tag or folder has a
 * custom icon, a button resets it to the default.
 */
const HOVER_SOURCE = 'lynx';

class IconPicker extends Modal {
  constructor(app, current, onPick) {
    super(app);
    this.current = current;
    this.onPick = onPick;
    const ids = typeof obsidian.getIconIds === 'function' ? obsidian.getIconIds() : [];
    this.ids = [...new Set(ids.map((i) => i.replace(/^lucide-/, '')))].sort();
  }

  onOpen() {
    this.modalEl.addClass('lynx-icon-modal');
    this.setTitle('Icon');
    const { contentEl } = this;
    const bar = contentEl.createDiv('lynx-icon-bar');
    const input = bar.createEl('input', { type: 'search', placeholder: `Search ${this.ids.length} icons…` });
    if (this.current) {
      const reset = bar.createEl('button', { text: 'Default' });
      reset.addEventListener('click', () => this.choose(null));
    }
    this.grid = contentEl.createDiv('lynx-icon-grid');
    this.observer = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        setIcon(e.target, e.target.dataset.icon);
        this.observer.unobserve(e.target);
      }
    }, { root: this.grid, rootMargin: '200px' });

    input.addEventListener('input', () => this.render(input.value));
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const first = this.grid.querySelector('.lynx-icon-cell');
      if (first) this.choose(first.dataset.icon);
    });
    this.render('');
    this.grid.querySelector('.is-active')?.scrollIntoView({ block: 'center' });
    // Phones: no focus, so the keyboard doesn't cover the grid on open.
    if (!Platform.isMobile) window.setTimeout(() => input.focus(), 0);
  }

  render(q) {
    q = q.toLowerCase().trim();
    this.observer.disconnect();
    this.grid.empty();
    const hits = q ? this.ids.filter((i) => i.includes(q)) : this.ids;
    if (!hits.length) { this.grid.createDiv({ cls: 'lynx-icon-empty', text: 'No icons found' }); return; }
    for (const id of hits) {
      const cell = this.grid.createDiv({ cls: 'lynx-icon-cell clickable-icon', attr: { 'aria-label': id, 'data-icon': id } });
      if (id === this.current) cell.addClass('is-active');
      cell.addEventListener('click', () => this.choose(id));
      this.observer.observe(cell);
    }
    this.grid.scrollTop = 0;
  }

  choose(id) {
    this.close();
    this.onPick(id);
  }

  onClose() {
    this.observer?.disconnect();
    this.contentEl.empty();
  }
}

/** Modal with a row of buttons; content is cleared on close. */
class Dialog extends Modal {
  /** Add a button to the bottom row; clicking runs onClick. */
  addButton(text, cls, onClick) {
    this.buttonsEl ??= this.contentEl.createDiv('modal-button-container');
    const button = this.buttonsEl.createEl('button', { text, cls });
    button.addEventListener('click', onClick);
    return button;
  }

  onClose() {
    this.contentEl.empty();
    this.buttonsEl = null;
  }
}

/** Single-field dialog. validate(value) returns an error message or null. */
class RenameModal extends Dialog {
  constructor(app, { title, value, validate, onSubmit, submitText = 'Rename' }) {
    super(app);
    Object.assign(this, { titleText: title, value, validate, onSubmit, submitText });
  }

  onOpen() {
    const { contentEl } = this;
    this.containerEl.addClass('lynx-name-dialog');
    this.setTitle(this.titleText);
    const input = contentEl.createEl('input', { type: 'text', value: this.value, cls: 'lynx-rename-input' });
    const error = contentEl.createDiv('lynx-rename-error');
    const submit = () => {
      const v = input.value.trim();
      if (this.value && v === this.value) { this.close(); return; }
      const msg = this.validate(v);
      if (msg) { error.setText(msg); return; }
      this.close();
      this.onSubmit(v);
    };
    this.addButton(this.submitText, 'mod-cta', submit);
    this.addButton('Cancel', '', () => this.close());
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submit(); }
    });
    input.addEventListener('input', () => error.setText(''));
    window.setTimeout(() => { input.focus(); input.select(); }, 0);
  }
}

/** Yes/no dialog for something destructive. */
class ConfirmModal extends Dialog {
  constructor(app, { title, text, action, onConfirm }) {
    super(app);
    Object.assign(this, { titleText: title, text, action, onConfirm });
  }

  onOpen() {
    this.setTitle(this.titleText);
    this.contentEl.createEl('p', { text: this.text });
    const ok = this.addButton(this.action, 'mod-warning', () => { this.close(); this.onConfirm(); });
    this.addButton('Cancel', '', () => this.close());
    window.setTimeout(() => ok.focus(), 0);
  }
}

/** Pick a folder by typing part of its path. */
class FolderPicker extends SuggestModal {
  constructor(app, isHidden, onPick) {
    super(app);
    this.onPick = onPick;
    this.folders = app.vault.getAllLoadedFiles()
      .filter((f) => f instanceof TFolder && !isHidden(f.path))
      .sort((a, b) => collator.compare(a.path, b.path));
    this.setPlaceholder('Move to folder…');
  }

  getSuggestions(q) {
    q = q.toLowerCase().trim();
    return this.folders.filter((f) => f.path.toLowerCase().includes(q)).slice(0, 200);
  }

  renderSuggestion(folder, el) {
    el.setText(folder.isRoot() ? 'Vault root' : folder.path);
  }

  onChooseSuggestion(folder) {
    this.onPick(folder);
  }
}

// ======================================================================
// Search
// ======================================================================

const MAX_RESULTS = 200;

/** Search terms: words, or "quoted phrases", lowercased. */
function parseQuery(q) {
  const terms = [];
  for (const m of q.toLowerCase().matchAll(/"([^"]+)"?|(\S+)/g)) {
    const t = (m[1] ?? m[2]).trim();
    if (t) terms.push(t);
  }
  return terms;
}

/**
 * Notes matching every term, in the title or anywhere in the text.
 * Title matches first, then most recently modified.
 */
function searchNotes(files, texts, terms, max = MAX_RESULTS) {
  if (!terms.length) return [];
  const hits = [];
  for (const file of files) {
    const title = file.basename.toLowerCase();
    const text = texts.get(file.path) ?? '';
    if (!terms.every((t) => title.includes(t) || text.includes(t))) continue;
    hits.push({ file, inTitle: terms.every((t) => title.includes(t)) });
  }
  hits.sort((a, b) => (b.inTitle - a.inTitle) || (b.file.stat.mtime - a.file.stat.mtime));
  return hits.slice(0, max).map((h) => h.file);
}

/** A short stretch of text around the first match, whitespace collapsed. */
function snippetAround(text, terms, before = 40, length = 160) {
  const lower = text.toLowerCase();
  let at = -1;
  for (const t of terms) {
    const i = lower.indexOf(t);
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  if (at < 0) return '';
  const start = Math.max(0, at - before);
  const piece = text.slice(start, start + length).replace(/\s+/g, ' ').trim();
  return (start > 0 ? '…' : '') + piece;
}

/** Fill el with text, wrapping each occurrence of a term in <mark>. */
function highlightInto(el, text, terms) {
  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(${escaped.join('|')})`, 'gi');
  text.split(re).forEach((part, i) => {
    if (!part) return;
    if (i % 2) el.createEl('mark', { text: part }); else el.appendText(part);
  });
}

/**
 * Full text of every note, lowercased, for search. Built on first search,
 * then kept current from vault events.
 */
class SearchIndex {
  constructor(app, isHidden) {
    this.app = app;
    this.isHidden = isHidden;
    this.texts = new Map(); // note path -> lowercased text
    this.ready = null;      // promise, once building has started
    this.loaded = false;
  }

  load() {
    this.ready ??= this.build();
    return this.ready;
  }

  async build() {
    const files = this.app.vault.getMarkdownFiles();
    for (let i = 0; i < files.length; i += 64) {
      await Promise.all(files.slice(i, i + 64).map((f) => this.read(f)));
    }
    this.loaded = true;
  }

  async read(file) {
    try {
      this.texts.set(file.path, (await this.app.vault.cachedRead(file)).toLowerCase());
    } catch {
      this.texts.delete(file.path);
    }
  }

  /** Follow vault changes for the plugin's lifetime. */
  attach(plugin) {
    const { vault } = this.app;
    plugin.registerEvent(vault.on('create', (f) => this.changed(f)));
    plugin.registerEvent(vault.on('modify', (f) => this.changed(f)));
    plugin.registerEvent(vault.on('delete', (f) => this.deleted(f)));
    plugin.registerEvent(vault.on('rename', (f, oldPath) => this.renamed(f, oldPath)));
    plugin.register(() => this.clear());
  }

  // Vault events. Ignored until the first search starts the index.
  changed(file) {
    if (this.ready && file instanceof TFile && file.extension === 'md') this.read(file);
  }

  deleted(file) {
    this.texts.delete(file.path);
  }

  renamed(file, oldPath) {
    if (!this.ready) return;
    if (file instanceof TFolder) {
      // Move the texts of every note inside, keyed by their new paths.
      const prefix = `${oldPath}/`;
      for (const [p, text] of [...this.texts]) {
        if (!p.startsWith(prefix)) continue;
        this.texts.delete(p);
        this.texts.set(file.path + p.slice(oldPath.length), text);
      }
      return;
    }
    this.texts.delete(oldPath);
    this.changed(file);
  }

  search(query) {
    const files = this.app.vault.getMarkdownFiles().filter((f) => !this.isHidden(f.path));
    return searchNotes(files, this.texts, parseQuery(query));
  }

  clear() {
    this.texts.clear();
    this.ready = null;
    this.loaded = false;
  }
}

/** Omnisearch's API, or null when the plugin isn't installed and enabled. */
function omnisearchApi(app) {
  return app.plugins?.plugins?.omnisearch?.api ?? null;
}

/** Type to find notes by title or text; pick one to open it. */
class SearchModal extends SuggestModal {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
    this.index = plugin.search;
    this.omni = omnisearchApi(plugin.app);
    this.token = 0;
    this.last = [];
    this.limit = MAX_RESULTS;
    this.setPlaceholder(this.omni ? 'Omnisearch notes' : 'Search notes');
    this.modalEl.addClass('lynx-search-modal');
  }

  onOpen() {
    super.onOpen();
    if (!this.omni && !this.index.loaded) {
      // Re-run the current query once every note has been read.
      this.index.load().then(() => this.inputEl.dispatchEvent(new Event('input')));
    }
  }

  getSuggestions(query) {
    this.terms = parseQuery(query);
    if (!this.terms.length) { this.emptyStateText = 'Type to search notes'; return []; }
    if (this.omni) return this.omniSuggestions(query);
    if (!this.index.loaded) { this.emptyStateText = 'Reading notes…'; return []; }
    this.emptyStateText = 'No matches';
    return this.index.search(query).map((file) => ({ file }));
  }

  /** Omnisearch, debounced. A superseded call keeps showing the last results. */
  async omniSuggestions(query) {
    const token = ++this.token;
    await new Promise((resolve) => window.setTimeout(resolve, 200));
    if (token !== this.token) return this.last;
    this.emptyStateText = 'No matches';
    try {
      const results = await this.omni.search(query);
      if (token !== this.token) return this.last;
      this.last = [];
      for (const r of results) {
        const file = this.app.vault.getFileByPath(r.path);
        if (file && !this.plugin.isHidden(file.path)) this.last.push({ file, excerpt: r.excerpt, words: r.foundWords });
        if (this.last.length >= MAX_RESULTS) break;
      }
    } catch (err) {
      reportError('Omnisearch failed', err);
      this.last = [];
    }
    return this.last;
  }

  renderSuggestion({ file, excerpt, words }, el) {
    const terms = words?.length ? words : this.terms;
    el.addClass('lynx-search-result');
    highlightInto(el.createDiv('lynx-search-title'), file.basename, terms);
    const snippet = el.createDiv('lynx-search-snippet');
    if (excerpt !== undefined) {
      const text = excerpt.replace(/<br\s*\/?>/gi, ' ').replace(/\s+/g, ' ').trim();
      if (text) highlightInto(snippet, text, terms); else snippet.remove();
      return;
    }
    this.app.vault.cachedRead(file).then((text) => {
      const s = snippetAround(text, terms);
      if (s) highlightInto(snippet, s, terms); else snippet.remove();
    }).catch(() => snippet.remove());
  }

  onChooseSuggestion({ file }, evt) {
    this.plugin.openFile(file, Keymap.isModEvent(evt));
  }
}

// ======================================================================
// Note strip: tags and links above the note title
// ======================================================================

/** Web addresses (and stray markdown links) that Obsidian may record as unresolved note links. */
function isWebLink(linkpath) {
  let p = linkpath;
  try { p = decodeURIComponent(linkpath); } catch { /* keep as is */ }
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(p) || p.includes('://') || p.includes('](');
}

/** A link target with a file extension other than .md (an attachment, not a note). */
function isAttachmentPath(linkpath) {
  const m = /\.([a-z0-9]{1,5})$/i.exec(linkpath);
  return !!m && /[a-z]/i.test(m[1]) && m[1].toLowerCase() !== 'md';
}

/** Shorten long text with an ellipsis (menus don't truncate on their own). */
function clip(text, max = 48) {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** Paths of notes that link to `path`, from metadataCache.resolvedLinks. */
function incomingPaths(resolvedLinks, path) {
  const out = [];
  for (const src in resolvedLinks) {
    if (src !== path && resolvedLinks[src][path]) out.push(src);
  }
  return out;
}

/**
 * Where a note links to, once each, in the order they first appear (properties,
 * then the text). Each is {file} for an existing note (link, note embed or
 * frontmatter link) or {missing} for a link target that doesn't exist yet.
 * Attachment embeds (images etc.) aren't counted.
 */
function outgoingLinks(app, file) {
  const cache = app.metadataCache.getFileCache(file);
  const found = new Map(); // keeps insertion order
  // Links and embeds are cached separately: merge them back into text order.
  const body = [
    ...(cache?.links ?? []).map((r) => [r, false]),
    ...(cache?.embeds ?? []).map((r) => [r, true]),
  ].sort(([a], [b]) => a.position.start.offset - b.position.start.offset);
  const frontmatter = (cache?.frontmatterLinks ?? []).map((r) => [r, false]);
  for (const [ref, isEmbed] of [...frontmatter, ...body]) {
    const linkpath = getLinkpath(ref.link);
    if (!linkpath) continue; // a link to a heading in this note
    if (isWebLink(linkpath)) continue;
    const dest = app.metadataCache.getFirstLinkpathDest(linkpath, file.path);
    if (dest) {
      if (dest.extension === 'md' && dest.path !== file.path) found.set(dest.path, { file: dest });
    } else if (!isEmbed && !isAttachmentPath(linkpath)) { // a missing .csv, .docx…: not a note
      const k = `missing:${linkpath.toLowerCase()}`;
      if (!found.has(k)) found.set(k, { missing: linkpath });
    }
  }
  return [...found.values()];
}

/** Pick an existing tag, or type a new one. */
class TagPicker extends SuggestModal {
  constructor(app, exclude, onPick) {
    super(app);
    this.onPick = onPick;
    this.exclude = new Set(exclude.map((t) => t.toLowerCase()));
    this.setPlaceholder('Add a tag…');
    this.emptyStateText = 'Type a tag name';
    const counts = app.metadataCache.getTags();
    this.tags = Object.keys(counts)
      .map((t) => t.slice(1))
      .filter((t) => !this.exclude.has(t.toLowerCase()))
      .sort((a, b) => counts[`#${b}`] - counts[`#${a}`] || collator.compare(a, b));
  }

  getSuggestions(q) {
    const query = q.trim().replace(/^#/, '');
    const lower = query.toLowerCase();
    const hits = this.tags.filter((t) => t.toLowerCase().includes(lower));
    const exact = hits.some((t) => t.toLowerCase() === lower) || this.exclude.has(lower);
    // Offer the typed name as a new tag when it's valid and not already a tag.
    if (query && !exact && !tagNameError(query)) hits.unshift({ create: query });
    return hits;
  }

  renderSuggestion(t, el) {
    el.addClass('lynx-tag-suggestion');
    if (t.create) {
      setIcon(el.createSpan('lynx-tag-suggestion-icon'), 'plus');
      el.createSpan({ text: `Create #${t.create}` });
    } else {
      setIcon(el.createSpan('lynx-tag-suggestion-icon'), DEFAULT_TAG_ICON);
      el.createSpan({ text: t });
    }
  }

  onChooseSuggestion(t) {
    this.onPick(t.create ?? t);
  }
}

/**
 * One quiet line above each Markdown note's title: its tags on the left,
 * links in and out on the right. Takes the place of the properties block
 * (unless the Properties setting is on). Drawn into both Live Preview and
 * Reading view, so switching modes finds it already there.
 */
class NoteStrips {
  constructor(plugin) {
    this.plugin = plugin;
    this.app = plugin.app;
    this.strips = new WeakMap();     // MarkdownView -> { source, preview, sig }
    this.refreshSoon = debounce(() => this.refreshAll(), 150, true);
  }

  attach() {
    const { plugin, app } = this;
    const { workspace, metadataCache, vault } = app;
    // Hide properties from the moment Lynx loads, not once the layout is
    // ready: notes restored at launch otherwise show the block, then lose it.
    this.syncBody();
    plugin.registerEvent(workspace.on('window-open', () => this.syncBody()));
    plugin.registerEvent(workspace.on('layout-change', () => this.refreshSoon()));
    // Opening a note redraws its line at once, in the same frame as the note
    // itself; waiting for the debounce showed the old note's line, then swapped.
    plugin.registerEvent(workspace.on('file-open', () => this.refreshActive()));
    plugin.registerEvent(workspace.on('active-leaf-change', () => this.refreshActive()));
    plugin.registerEvent(metadataCache.on('resolved', () => this.refreshSoon()));
    plugin.registerEvent(metadataCache.on('changed', () => this.refreshSoon()));
    plugin.registerEvent(vault.on('rename', () => this.refreshSoon()));
    plugin.registerEvent(vault.on('delete', () => this.refreshSoon()));
    plugin.register(() => this.detachAll());
    this.refreshAll(); // notes already open (plugin reloaded, or a late load)
    workspace.onLayoutReady(() => this.refreshAll());
  }

  get enabled() {
    const s = this.plugin.settings;
    return s.editorTags || s.editorLinks;
  }

  markdownViews() {
    return this.app.workspace.getLeavesOfType('markdown')
      .map((l) => l.view).filter((v) => v instanceof MarkdownView);
  }

  /** Each window's body, pop-outs included (every window holds at least one leaf). */
  syncBody(hide = !this.plugin.settings.editorProps) {
    this.app.workspace.iterateAllLeaves((l) => l.view.containerEl.doc.body.toggleClass('lynx-hide-props', hide));
  }

  refreshAll() {
    this.syncBody();
    for (const view of this.markdownViews()) this.refreshView(view);
  }

  refreshActive() {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (view) this.refreshView(view);
    this.refreshSoon(); // other open notes' backlink counts may change too
  }

  refreshView(view) {
    if (this.enabled && view.file) this.render(view);
    else this.detach(view);
  }

  detach(view) {
    const st = this.strips.get(view);
    if (!st) return;
    st.source.remove();
    st.preview.remove();
    this.strips.delete(view);
  }

  detachAll() {
    this.syncBody(false);
    for (const view of this.markdownViews()) this.detach(view);
  }

  /** Put the strip in place in both modes (they may have been re-rendered), then fill it if anything changed. */
  render(view) {
    let st = this.strips.get(view);
    if (!st) {
      st = { source: this.createStrip(), preview: this.createStrip(), sig: '' };
      this.strips.set(view, st);
    }
    const place = (el, parent) => {
      if (parent && el.parentElement !== parent) parent.prepend(el);
    };
    // Direct-child selectors, so embedded notes' own headers never match.
    place(st.source, view.contentEl.querySelector(':scope > .markdown-source-view .cm-scroller > .cm-sizer'));
    place(st.preview, view.previewMode?.containerEl.querySelector(':scope > .markdown-preview-sizer > .mod-header'));

    const file = view.file;
    const { editorTags, editorLinks, tagIcons } = this.plugin.settings;
    const tags = editorTags ? fileTags(this.app, file) : [];
    const links = editorLinks ? this.collectLinks(file) : null;
    const data = { tags, inCount: links?.inPaths.length ?? 0, outCount: links?.out.length ?? 0 };
    const icons = tags.map((tag) => tagIcons[tag.toLowerCase()]);
    const sig = JSON.stringify([file.path, data, icons, editorTags, editorLinks]);
    if (sig === st.sig) return;
    st.sig = sig;
    for (const el of [st.source, st.preview]) this.fill(el, view, data);
  }

  createStrip() {
    const el = createDiv('lynx-strip');
    // Keep clicks here from moving the editor's cursor.
    el.addEventListener('mousedown', (e) => e.stopPropagation());
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    return el;
  }

  collectLinks(file) {
    const out = outgoingLinks(this.app, file);
    // A note linked both ways is listed (and counted) once, under Linked Notes.
    const linked = new Set(out.map((l) => l.file?.path));
    const inPaths = incomingPaths(this.app.metadataCache.resolvedLinks, file.path).filter((p) => !linked.has(p));
    return { inPaths, out };
  }

  fill(el, view, { tags, inCount, outCount }) {
    el.empty();
    const { editorTags, editorLinks } = this.plugin.settings;
    const left = el.createDiv('lynx-strip-tags'); // kept when empty: it pushes the links right
    if (editorTags) this.fillTags(left, view, tags);
    if (editorLinks && (inCount || outCount)) {
      const right = el.createDiv('lynx-strip-links');
      const label = [outCount && plural(outCount, 'linked note'), inCount && plural(inCount, 'backlinked note')].filter(Boolean).join(' · ');
      const b = right.createSpan({ cls: 'lynx-strip-count', attr: { 'aria-label': label } });
      setIcon(b, 'link');
      b.createSpan({ text: String(inCount + outCount) });
      b.addEventListener('click', (e) => this.linksMenu(e, view));
    }
    el.toggleClass('is-empty', !el.querySelector('.lynx-strip-tags > *, .lynx-strip-links'));
  }

  fillTags(left, view, tags) {
    const file = view.file;
    tags.forEach((t) => {
      const tag = left.createSpan({ cls: 'lynx-strip-tag', attr: { 'aria-label': `#${t}` } });
      setIcon(tag.createSpan('lynx-strip-tag-icon'), this.plugin.settings.tagIcons[t.toLowerCase()] || DEFAULT_TAG_ICON);
      tag.createSpan({ text: t.split('/').pop() });
      // Touch has no right-click, so a tap there opens the tag's menu.
      tag.addEventListener('click', (e) => {
        if (Platform.isMobile) this.tagMenu(e, view.file, t).showAtMouseEvent(e);
        else this.revealTag(t);
      });
      tag.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        this.tagMenu(e, view.file, t).showAtMouseEvent(e);
      });
    });
    const add = left.createSpan({ cls: 'lynx-strip-add', attr: { 'aria-label': 'Add tag' } });
    setIcon(add, 'plus');
    if (!tags.length) add.createSpan({ text: 'Add tag' });
    add.addEventListener('click', () => {
      new TagPicker(this.app, fileTags(this.app, file), (t) => addTagTo(this.app, [file], t, true)).open();
    });
  }

  /** Links in the order they appear, then backlinks A–Z; picking one opens it here (Cmd/Ctrl: new tab). */
  linksMenu(e, view) {
    const file = view.file;
    const { inPaths, out } = this.collectLinks(file); // fresh, not from the last draw
    const byName = (a, b) => collator.compare(a.basename, b.basename);
    const open = (f) => (evt) => this.app.workspace.getLeaf(Keymap.isModEvent(evt)).openFile(f);
    const backlinks = inPaths.map((p) => this.app.vault.getAbstractFileByPath(p)).filter((f) => f instanceof TFile).sort(byName);

    const menu = new Menu();
    const hasOut = out.length > 0;
    const create = (name) => (evt) => this.app.workspace.openLinkText(name, file.path, Keymap.isModEvent(evt));
    // Desktop: a heading per kind. iOS styles a menu's first label unlike the rest, so
    // mobile has one "Links" title and direction icons stand in for the headings.
    const mobile = Platform.isMobile;
    const heading = (title) => menu.addItem((i) => i.setTitle(title).setIsLabel(true).setDisabled(!mobile));
    if (mobile) heading('Links');
    if (hasOut) {
      if (!mobile) heading('Linked Notes');
      for (const { file: f, missing: name } of out) {
        if (f) addMenuItem(menu, clip(f.basename), mobile ? 'links-going-out' : 'file-text', open(f));
        else addMenuItem(menu, clip(name), mobile ? 'links-going-out' : 'file-plus', create(name));
      }
    }
    if (backlinks.length) {
      if (hasOut) menu.addSeparator();
      if (!mobile) heading('Backlinked Notes');
      for (const f of backlinks) addMenuItem(menu, clip(f.basename), mobile ? 'links-coming-in' : 'file-text', open(f));
    }
    const r = e.currentTarget.getBoundingClientRect();
    menu.showAtPosition({ x: r.left, y: r.bottom + 4 });
  }

  tagMenu(e, file, tag) {
    const menu = new Menu();
    addMenuItem(menu, 'Show in Lynx', VIEW_ICON, () => this.revealTag(tag));
    if (hasFrontmatterTag(this.app, file, tag)) {
      addMenuItem(menu, 'Remove from note', 'x', () => removeFrontmatterTag(this.app, file, tag));
    }
    const view = this.lynxView();
    const node = view?.index.tagMap.get(tag.toLowerCase());
    if (node) addMenuItem(menu, 'Rename tag…', 'pencil', () => view.promptRenameTag(node));
    return menu;
  }

  lynxView() {
    const view = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0]?.view;
    return view instanceof LynxView ? view : null;
  }

  async revealTag(tag) {
    const view = await this.plugin.activate(true);
    view?.revealTag(tag.toLowerCase());
  }
}


// ======================================================================
// The view
// ======================================================================

function sameCollection(a, b) {
  return a?.type === b?.type && a?.path === b?.path && a?.key === b?.key;
}

class LynxView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    // Note list
    this.items = [];               // TFile[] in the current list (keyboard navigation)
    this.paths = [];               // their paths, same order
    this.entries = [];             // list entries: files plus group headers
    this.offsets = [];             // top position (px) of each entry
    this.entryIndex = new Map();   // entry key -> index
    this.rendered = new Map();     // entry key (file path or group:…) -> element
    this.dirty = new Set();        // paths to re-index and redraw on the next vault refresh
    this.previewCache = new Map(); // path -> {mtime, text}, least recently used first
    this.activePath = null;        // the open note
    this.picked = new Set();       // multi-selection (paths); empty = just the open note
    this.anchor = null;            // where shift-click and shift-arrow ranges start
    this.cursor = null;            // the far end of a keyboard range
    this.raf = 0;
    this.geo = rowGeometry(plugin.settings);
    // Tag index
    this.index = null;             // TagIndex, created on first refresh
    this.needFullIndex = true;     // full rescan on next refresh (startup, folder changes)
    this.pendingTagKey = null;     // a just-renamed tag the index hasn't caught up with yet
  }

  get s() { return this.plugin.settings; }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'Lynx'; }
  getIcon() { return VIEW_ICON; }

  // ---------------- lifecycle ----------------

  attachAltStyles(css) {
    // Constructed stylesheets belong to one document. Recreate ours on window moves.
    let detach;
    const attach = (win) => {
      detach?.();
      const doc = win.document;
      if (!('adoptedStyleSheets' in doc)) return;
      const sheet = new win.CSSStyleSheet();
      sheet.replaceSync(css);
      doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
      detach = () => { doc.adoptedStyleSheets = doc.adoptedStyleSheets.filter((s) => s !== sheet); };
    };
    attach(this.contentEl.win);
    this.register(this.contentEl.onWindowMigrated(attach));
    this.register(() => detach?.());
  }

  async onOpen() {
    const root = this.contentEl;
    root.empty();
    root.addClass('lynx-view', 'lynx-local-view');
    if (this.plugin.altStyles) this.attachAltStyles(this.plugin.altStyles);

    // Side by side when there's room; otherwise one pane at a time, sliding
    // between them (see updateLayout). The pieces for both layouts always exist.
    this.navEl = root.createDiv({ cls: 'lynx-nav', attr: { tabindex: '-1' } });
    this.registerDomEvent(this.navEl, 'keydown', (e) => this.onNavKey(e));
    this.setupDivider(root.createDiv('lynx-divider'));

    const list = root.createDiv('lynx-list');
    const header = list.createDiv('lynx-list-header');
    // Chevron + title form one back button (showPane ignores it side by side).
    const heading = header.createDiv('lynx-list-heading');
    setIcon(heading.createDiv({ cls: 'clickable-icon lynx-back', attr: { 'aria-label': 'Back' } }), 'chevron-left');
    this.headerIcon = heading.createSpan({ cls: 'lynx-list-icon', attr: { 'aria-hidden': 'true' } });
    this.headerTitle = heading.createDiv('lynx-list-title');
    this.registerDomEvent(heading, 'click', () => this.showPane('nav'));
    this.setupSwipeBack(list);
    const newBtn = header.createDiv({ cls: 'clickable-icon', attr: { 'aria-label': 'New note' } });
    setIcon(newBtn, 'square-pen');
    this.registerDomEvent(newBtn, 'click', () => this.createNote());

    this.listScroll = list.createDiv({ cls: 'lynx-list-scroll', attr: { tabindex: '0' } });
    this.spacer = this.listScroll.createDiv('lynx-list-spacer');
    this.emptyEl = this.listScroll.createDiv('lynx-empty');

    this.registerDomEvent(this.listScroll, 'scroll', () => this.queueRender());
    this.registerDomEvent(this.listScroll, 'keydown', (e) => this.onListKey(e));
    for (const pane of [this.navEl, this.listScroll]) {
      const clearKeyboard = () => pane.removeClass('is-keyboard');
      this.registerDomEvent(pane, 'blur', clearKeyboard);
      this.registerDomEvent(pane, 'pointerdown', clearKeyboard);
    }
    const ro = new ResizeObserver(() => {
      if (this.pendingReveal) this.finishMobileReveal();
      this.queueRender();
    });
    ro.observe(this.listScroll);
    if (Platform.isMobile) {
      // A drawer can slide into view without changing size.
      const visible = new IntersectionObserver(([entry]) => {
        if (entry.isIntersecting) this.finishMobileReveal();
      });
      visible.observe(this.listScroll);
      this.register(() => visible.disconnect());
    }
    const layoutRo = new ResizeObserver(() => this.updateLayout());
    layoutRo.observe(root);
    this.register(() => { ro.disconnect(); layoutRo.disconnect(); });

    this.registerVaultEvents();
    this.activePath = this.app.workspace.getActiveFile()?.path ?? null;
    // When stacked, open on the note list if something is selected, else on folders/tags.
    this.pane = this.s.selection ? 'list' : 'nav';
    this.updateLayout();
    this.refresh(true);
  }

  async onClose() {
    if (this.raf) this.contentEl.win.cancelAnimationFrame(this.raf);
  }

  registerVaultEvents() {
    const { vault, metadataCache, workspace } = this.app;
    this.scheduleRefresh = debounce(() => this.refresh(false), 200, true);
    const touch = (file, oldPath) => {
      // A folder move or delete changes many paths at once: rescan everything.
      if (file instanceof TFolder) this.needFullIndex = true;
      for (const p of [file?.path, oldPath]) {
        if (!p) continue;
        this.dirty.add(p);
        this.previewCache.delete(p);
      }
      this.scheduleRefresh();
    };
    this.registerEvent(vault.on('create', (f) => touch(f)));
    this.registerEvent(vault.on('delete', (f) => { this.onDelete(f); touch(f); }));
    this.registerEvent(vault.on('rename', (f, oldPath) => { this.onRename(f, oldPath); touch(f, oldPath); }));
    this.registerEvent(metadataCache.on('changed', (f) => touch(f)));
    // Once Obsidian finishes indexing at startup, rescan so every note's tags are in.
    let resolvedOnce = metadataCache.resolved === true;
    this.registerEvent(metadataCache.on('resolved', () => {
      if (resolvedOnce) return;
      resolvedOnce = true;
      this.needFullIndex = true;
      this.scheduleRefresh();
    }));
    this.registerEvent(workspace.on('file-open', (file) => this.onFileOpen(file)));
  }

  /** Keep the selection, expanded folders and folder preferences pointing at renamed folders. */
  onRename(file, oldPath) {
    if (!(file instanceof TFolder)) return;
    let changed = false;
    const moved = (p) => {
      if (p !== oldPath && !p.startsWith(`${oldPath}/`)) return p;
      changed = true;
      return file.path + p.slice(oldPath.length);
    };
    const sel = this.s.selection;
    if (sel?.type === 'folder') sel.path = moved(sel.path);
    this.s.expandedFolders = this.s.expandedFolders.map(moved);
    this.s.hiddenFolders = this.s.hiddenFolders.map(moved);
    if (this.s.hiddenFolders.length) this.plugin.settingTab.update();
    this.remapPreferences('folder', moved);
    if (changed) this.plugin.saveSoon();
  }

  /** Forget preferences of deleted folders, so a new folder of the same name starts plain. */
  onDelete(file) {
    if (!(file instanceof TFolder)) return;
    const gone = (p) => p === file.path || p.startsWith(`${file.path}/`);
    const s = this.s;
    let changed = this.remapPreferences('folder', (p) => (gone(p) ? null : p));
    if (s.expandedFolders.some(gone)) {
      s.expandedFolders = s.expandedFolders.filter((p) => !gone(p));
      changed = true;
    }
    if (s.selection?.type === 'folder' && gone(s.selection.path)) {
      s.selection = { type: 'all' };
      this.picked.clear();
      this.listScroll.scrollTop = 0;
      changed = true;
    }
    if (changed) this.plugin.saveSoon();
  }

  /** Return the original key to keep a preference, a new key to move it, or null to delete it. */
  remapPreferences(type, map) {
    const tags = type === 'tag';
    const settings = tags ? [this.s.tagIcons, this.s.tagSortOrders] : [this.s.folderIcons, this.s.folderSortOrders];
    let changed = false;
    for (const prefs of settings) {
      const moved = [];
      for (const [key, value] of Object.entries(prefs)) {
        const next = map(key);
        if (next === key) continue;
        delete prefs[key];
        if (next !== null) moved.push([next, value]);
        changed = true;
      }
      // When merging tags, keep any preferences already set on the destination.
      for (const [key, value] of moved) {
        if (!tags || !Object.hasOwn(prefs, key)) prefs[key] = value;
      }
    }
    return changed;
  }

  // ---------------- data ----------------

  refresh(force) {
    if (!this.navEl) return;
    const full = this.needFullIndex;
    const treeChanged = this.syncIndex();
    const previous = this.s.selection;
    this.validateSelection();
    const changed = !sameCollection(previous, this.s.selection);
    if (force || treeChanged) this.renderNav();
    else if (changed) this.updateNavSelection();
    if (force || full || changed || this.listNeedsRebuild()) {
      this.refreshList(force);
    } else {
      // A tag's spelling can change without changing its lowercase key.
      if (treeChanged && this.s.selection?.type === 'tag') this.headerTitle.setText(this.selectionLabel());
      this.refreshDirtyRows();
    }
    this.dirty.clear();
  }

  /** Update membership and report whether the navigation tree needs rebuilding. */
  syncIndex() {
    if (!this.index) this.index = new TagIndex(this.app, (p) => this.plugin.isHidden(p));
    const full = this.needFullIndex;
    const version = this.index.treeVersion;
    if (full) {
      this.index.rebuild();
      this.needFullIndex = false;
    } else if (this.dirty.size) {
      this.index.update(this.dirty);
    }
    return full || (this.s.showNavTags && version !== this.index.treeVersion);
  }

  /** If the selection no longer exists (or its section is hidden), fall back to the first item. */
  validateSelection() {
    const s = this.s;
    const sel = s.selection;
    const ok =
      sel?.type === 'all' || sel?.type === 'untagged' ||
      (sel?.type === 'folder' && s.showFolders && !this.plugin.isHidden(sel.path) &&
        this.app.vault.getAbstractFileByPath(sel.path) instanceof TFolder) ||
      (sel?.type === 'tag' && s.showNavTags && (this.index.tagMap.has(sel.key) || sel.key === this.pendingTagKey));
    if (!ok) s.selection = { type: 'all' };
  }

  /** Open only the ancestors needed to show this collection. */
  expandAncestors(sel) {
    if (sel?.type === 'untagged' && !this.s.notesExpanded) {
      this.s.notesExpanded = true;
      return true;
    }
    if (sel?.type !== 'folder' && sel?.type !== 'tag') return false;
    const expanded = sel.type === 'folder' ? this.s.expandedFolders : this.s.expandedTags;
    const path = sel.type === 'folder' ? sel.path : sel.key;
    const before = expanded.length;
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
      const parent = path.slice(0, i);
      if (!expanded.includes(parent)) expanded.push(parent);
    }
    return expanded.length !== before;
  }

  select(sel, pane = 'list') {
    this.pendingReveal = null;
    const changed = !sameCollection(this.s.selection, sel);
    const showTags = sel.type === 'tag' && !this.s.showNavTags;
    if (showTags) this.s.showNavTags = true;
    const expanded = this.expandAncestors(sel);
    if (changed) {
      this.s.selection = sel;
      this.picked.clear();
      this.listScroll.scrollTop = 0;
    }
    if (changed || expanded || showTags) this.plugin.saveSoon();
    if (expanded || showTags) this.renderNav();
    else if (changed) this.updateNavSelection();
    if (changed) this.refreshList(true);
    this.showPane(pane);
  }

  /** Files for stored paths, skipping any that no longer exist. */
  filesAt(paths) {
    const files = [];
    for (const p of paths) {
      const f = this.app.vault.getAbstractFileByPath(p);
      if (f instanceof TFile) files.push(f);
    }
    return files;
  }

  /** The current selection's files, sorted. */
  computeItems(sortOrder) {
    const sel = this.s.selection;
    let files = [];
    if (sel?.type === 'all') {
      // Notes includes files in every visible folder.
      files = this.app.vault.getFiles().filter((f) => isListable(this.app, f) && !this.plugin.isHidden(f.path));
    } else if (sel?.type === 'folder') {
      const folder = this.app.vault.getAbstractFileByPath(sel.path);
      if (folder instanceof TFolder) files = folder.children.filter((c) => c instanceof TFile && isListable(this.app, c));
    } else if (sel?.type === 'tag') {
      const node = this.index.tagMap.get(sel.key);
      if (node) files = this.filesAt(this.index.pathsUnder(node));
    } else if (sel?.type === 'untagged') {
      files = this.filesAt(this.index.untagged);
    }
    return files.sort(fileComparator(sortOrder));
  }

  selectionLabel() {
    const sel = this.s.selection;
    if (sel?.type === 'all') return 'Notes';
    if (sel?.type === 'folder') return this.app.vault.getAbstractFileByPath(sel.path)?.name ?? '';
    if (sel?.type === 'tag') return this.index.tagMap.get(sel.key)?.path ?? '';
    if (sel?.type === 'untagged') return 'Untagged';
    return '';
  }

  // ---------------- left pane ----------------

  selectionIcon() {
    const row = this.navRows[this.navIndex];
    if (row?.selected) return row.icon;
    // The collection can remain selected when its parent is collapsed.
    const sel = this.s.selection;
    if (sel?.type === 'untagged') return 'tags';
    if (sel?.type === 'tag') {
      const node = this.index.tagMap.get(sel.key);
      return tagIcon(this.s.tagIcons[sel.key], node?.children.size, this.s.expandedTags.includes(sel.key));
    }
    if (sel?.type === 'folder') {
      const folder = this.app.vault.getAbstractFileByPath(sel.path);
      const children = folder?.children.some((f) => f instanceof TFolder && !this.plugin.isHidden(f.path));
      return folderIcon(this.s.folderIcons[sel.path], children, this.s.expandedFolders.includes(sel.path));
    }
    return null;
  }

  sortedFolders(folder) {
    return folder.children
      .filter((c) => c instanceof TFolder && !this.plugin.isHidden(c.path))
      .sort((a, b) => collator.compare(a.name, b.name));
  }

  updateNavSelection() {
    if (!this.navRows) return;
    const sel = this.s.selection;
    this.navIndex = -1;
    for (let i = 0; i < this.navRows.length; i++) {
      const row = this.navRows[i];
      const selected = !!row.collection && sameCollection(row.collection, sel);
      if (selected) this.navIndex = i;
      if (selected !== !!row.selected) {
        row.selected = selected;
        row.item.toggleClass('is-selected', selected);
      }
    }
    const icon = this.s.showIcons && this.selectionIcon();
    this.headerIcon.empty();
    if (icon) setIcon(this.headerIcon, icon);
    // Pointer clicks also focus the tree. Only keyboard navigation should scroll to the selection.
    if (this.navEl.doc.activeElement === this.navEl && this.navEl.hasClass('is-keyboard')) this.markNavCursor();
  }

  renderNav() {
    const el = this.navEl;
    const scroll = el.scrollTop;
    this.navRows = [];
    el.empty();
    const { s } = this;
    const renderFolder = (folder, depth) => {
      const subs = this.sortedFolders(folder);
      const expanded = s.expandedFolders.includes(folder.path);
      const item = this.navItem(el, {
        depth, tree: true, label: folder.name, icon: folderIcon(s.folderIcons[folder.path], subs.length > 0, expanded),
        hasChildren: subs.length > 0, expanded,
        onToggle: () => this.toggleExpanded('expandedFolders', folder.path),
        collection: { type: 'folder', path: folder.path },
        onMenu: (e) => this.folderMenu(e, folder),
      });
      this.makeDropTarget(item, 'move', (files) => this.moveFiles(files, folder));
      if (expanded) subs.forEach((f) => renderFolder(f, depth + 1));
    };

    const renderTag = (node, depth) => {
      const kids = this.index.sortedChildren(node);
      const expanded = s.expandedTags.includes(node.key);
      const item = this.navItem(el, {
        depth, tree: true, label: node.name, icon: tagIcon(s.tagIcons[node.key], kids.length > 0, expanded),
        hasChildren: kids.length > 0, expanded,
        onToggle: () => this.toggleExpanded('expandedTags', node.key),
        collection: { type: 'tag', key: node.key },
        onMenu: (e) => this.tagMenu(e, node),
      });
      this.makeDropTarget(item, 'copy', (files) => this.addTag(files, node.path));
      if (expanded) kids.forEach((k) => renderTag(k, depth + 1));
    };

    if (s.showSearch) this.navItem(el, {
      depth: 0, label: 'Search', icon: 'search',
      onSelect: () => new SearchModal(this.plugin).open(),
    });
    const root = this.app.vault.getRoot();
    const notes = this.navItem(el, {
      depth: 0, tree: true, label: 'Notes', icon: 'layers',
      hasChildren: true, expanded: s.notesExpanded,
      onToggle: () => {
        this.s.notesExpanded = !this.s.notesExpanded;
        this.plugin.saveSoon();
        this.renderNav();
      },
      collection: { type: 'all' },
      onMenu: (e) => this.showFileMenu(e, root, (menu) => {
        addMenuItem(menu, 'New note', 'square-pen', () => this.createNote(root));
        addMenuItem(menu, 'New folder', 'folder-plus', () => this.promptNewFolder(root));
        this.addSortItem(menu, e, { type: 'all' });
      }),
    });
    this.makeDropTarget(notes, 'move', (files) => this.moveFiles(files, root));
    if (s.notesExpanded) {
      const collection = { type: 'untagged' };
      this.navItem(el, {
        depth: 1, tree: true, label: 'Untagged', icon: 'tags', collection,
        onMenu: (e) => {
          const menu = new Menu();
          this.addSortItem(menu, e, collection);
          menu.showAtMouseEvent(e);
        },
      });
    }

    const folders = s.showFolders ? this.sortedFolders(root) : [];
    if (folders.length) el.createDiv('lynx-nav-sep');
    folders.forEach((folder) => renderFolder(folder, 0));
    const tags = s.showNavTags ? this.index.sortedChildren() : [];
    if (tags.length) el.createDiv('lynx-nav-sep');
    tags.forEach((node) => renderTag(node, 0));
    el.scrollTop = scroll;
    this.updateNavSelection();
  }

  navItem(parent, o) {
    const item = parent.createDiv('lynx-nav-item');
    this.navRows.push({ ...o, item });
    item.style.setProperty('--lynx-depth', String(o.depth)); // indent: see .lynx-nav-item

    // Search reserves the caret slot when tree icons occupy the next column.
    const showCaret = this.s.showCarets && (o.tree || this.s.showIcons);
    const showIcon = o.icon && (!o.tree || this.s.showIcons);
    if (showCaret) {
      const caret = item.createSpan('lynx-nav-icon lynx-nav-caret');
      if (o.hasChildren) setIcon(caret, o.expanded ? 'chevron-down' : 'chevron-right');
    }
    if (showIcon) setIcon(item.createSpan('lynx-nav-icon'), o.icon);
    const label = item.createSpan({ cls: 'lynx-nav-label', text: o.label });

    item.addEventListener('click', (e) => {
      // The caret, icon and gaps before the label form one full-height tap target.
      if (o.hasChildren && (showCaret || showIcon) && e.clientX < label.getBoundingClientRect().left) o.onToggle();
      else if (o.collection) this.select(o.collection);
      else o.onSelect();
    });
    if (o.hasChildren) item.addEventListener('dblclick', () => o.onToggle());
    if (o.onMenu) item.addEventListener('contextmenu', (e) => { e.preventDefault(); o.onMenu(e); });
    return item;
  }

  toggleExpanded(key, id) {
    const arr = this.s[key];
    const i = arr.indexOf(id);
    if (i >= 0) arr.splice(i, 1); else arr.push(id);
    this.plugin.saveSoon();
    this.renderNav();
  }

  // ---------------- menus ----------------

  /** Show a menu with Obsidian's own file/folder items (from core and other plugins) appended. */
  showFileMenu(e, file, build, after) {
    const menu = new Menu();
    if (build) { build(menu); menu.addSeparator(); }
    this.app.workspace.trigger('file-menu', menu, file, 'file-explorer-context-menu', null);
    if (after) { menu.addSeparator(); after(menu); }
    menu.showAtMouseEvent(e);
  }

  addPinItem(menu, files) {
    const pinned = new Set(this.s.pinned);
    const pin = files.some((file) => !pinned.has(file.path));
    const count = files.length > 1 ? ' ' + plural(files.length, 'file') : '';
    addMenuItem(menu, pin ? `Pin${count} to top` : `Unpin${count}`, pin ? 'pin' : 'pin-off', () => {
      // Settings may have synced while the menu was open.
      const paths = new Set(this.s.pinned);
      for (const file of files) {
        if (pin) paths.add(file.path);
        else paths.delete(file.path);
      }
      this.s.pinned = [...paths];
      return this.plugin.applySettings();
    });
  }

  /** Menu for several selected files: Lynx's own actions plus other plugins' 'files-menu' items. */
  filesMenu(e, files) {
    const menu = new Menu();
    this.addPinItem(menu, files);
    addMenuItem(menu, `Open ${plural(files.length, 'file')} in new tabs`, 'copy-plus', async () => {
      for (const f of files) await this.app.workspace.getLeaf('tab').openFile(f);
    });
    addMenuItem(menu, 'Move to…', 'folder-input',
      () => new FolderPicker(this.app, (p) => this.plugin.isHidden(p), (folder) => this.moveFiles(files, folder)).open());
    menu.addSeparator();
    menu.addItem((i) => i.setTitle(`Delete ${plural(files.length, 'file')}`).setIcon('trash-2').setWarning(true)
      .onClick(() => this.confirmDelete(files)));
    menu.addSeparator();
    this.app.workspace.trigger('files-menu', menu, files, 'file-explorer-context-menu', null);
    menu.showAtMouseEvent(e);
  }

  addSortItem(menu, e, selection) {
    menu.addItem((item) => {
      item.setIcon('arrow-down-wide-narrow');
      // Desktop supports nested menus, but setSubmenu isn't part of the public API.
      if (!Platform.isMobile && typeof item.setSubmenu === 'function') {
        item.setTitle('Sort by');
        this.fillSortMenu(item.setSubmenu(), selection);
        return;
      }
      item.setTitle('Sort by…').onClick(() => {
        this.contentEl.win.requestAnimationFrame(() => {
          const choices = new Menu();
          this.fillSortMenu(choices, selection);
          choices.showAtMouseEvent(e);
        });
      });
    });
  }

  fillSortMenu(menu, selection) {
    const current = this.sortOverride(selection);
    const choice = (key, label) => menu.addItem((item) => item.setTitle(label).setChecked(current === key)
      .onClick(async () => {
        if (key === this.sortOverride(selection)) return;
        if (selection.type === 'untagged') this.s.untaggedSortOrder = key;
        else {
          const [orders, name] = this.sortMapEntry(selection);
          if (key === null) delete orders[name];
          else orders[name] = key;
        }
        await this.plugin.applySettings();
      }));

    const [field, directions] = SORT_GROUPS.find(([, options]) => Object.hasOwn(options, this.s.sortOrder));
    choice(null, `Default (${field}, ${directions[this.s.sortOrder]})`);
    for (const [label, options] of SORT_GROUPS) {
      menu.addSeparator();
      for (const [key, direction] of Object.entries(options)) choice(key, `${label} (${direction})`);
    }
  }

  addIconItem(menu, setting, key) {
    addMenuItem(menu, 'Icon…', 'image', () => new IconPicker(this.app, this.s[setting][key()], (id) => {
      const icons = this.s[setting];
      if (id) icons[key()] = id;
      else delete icons[key()];
      this.plugin.applySettings();
    }).open());
  }

  folderMenu(e, folder) {
    this.showFileMenu(e, folder, (menu) => {
      addMenuItem(menu, 'New note', 'square-pen', () => this.createNote(folder));
      addMenuItem(menu, 'New folder', 'folder-plus', () => this.promptNewFolder(folder));
      this.addSortItem(menu, e, { type: 'folder', path: folder.path });
      addMenuItem(menu, 'Rename…', 'pencil', () => this.promptRenameFolder(folder));
      this.addIconItem(menu, 'folderIcons', () => folder.path);
      addMenuItem(menu, 'Hide…', 'eye-off', () => this.confirmHideFolder(folder));
    }, folder.isRoot() ? null : (menu) => {
      menu.addItem((i) => i.setTitle('Delete folder…').setIcon('trash-2').setWarning(true)
        .onClick(() => this.deleteFolder(folder)));
    });
  }

  async deleteFolder(folder) {
    if (folder.isRoot()) return;
    try {
      await this.app.fileManager.promptForDeletion(folder);
    } catch (err) {
      reportError(`Couldn't delete folder ${folder.name}`, err);
    }
  }

  tagMenu(e, node) {
    const menu = new Menu();
    addMenuItem(menu, 'New note', 'square-pen', () => this.createNote(null, node.path));
    this.addSortItem(menu, e, { type: 'tag', key: node.key });
    addMenuItem(menu, 'Rename…', 'pencil', () => this.promptRenameTag(node));
    this.addIconItem(menu, 'tagIcons', () => node.key);
    menu.addSeparator();
    menu.addItem((i) => i.setTitle('Delete…').setIcon('trash-2').setWarning(true).onClick(() => this.confirmDeleteTag(node)));
    menu.showAtMouseEvent(e);
  }

  // ---------------- file and tag operations ----------------

  async createNote(folder, tagPath) {
    const sel = this.s.selection;
    const { vault, fileManager, workspace } = this.app;
    if (!folder && sel?.type === 'folder') folder = vault.getAbstractFileByPath(sel.path);
    if (!(folder instanceof TFolder)) folder = fileManager.getNewFileParent(workspace.getActiveFile()?.path ?? '');
    if (tagPath === undefined && sel?.type === 'tag') tagPath = this.index.tagMap.get(sel.key)?.path;

    const base = folder.isRoot() ? '' : `${folder.path}/`;
    let name = 'Untitled';
    for (let n = 1; vault.getAbstractFileByPath(normalizePath(`${base}${name}.md`)); n++) name = `Untitled ${n}`;
    const content = tagPath ? `---\ntags:\n  - ${tagPath}\n---\n` : '';
    const file = await vault.create(normalizePath(`${base}${name}.md`), content);
    // The new note may open before the tag index has caught up.
    this.creatingNote = file;
    try {
      await workspace.getLeaf(false).openFile(file, { state: { mode: 'source' }, eState: { rename: 'all' } });
    } finally {
      this.creatingNote = null;
    }
  }

  /** Move files into a folder; one notice sums it up. */
  async moveFiles(files, folder) {
    const name = folder.isRoot() ? 'vault root' : folder.name;
    let moved = 0;
    const clashes = [];
    for (const file of files) {
      if (file.parent?.path === folder.path) continue;
      const dest = normalizePath(folder.isRoot() ? file.name : `${folder.path}/${file.name}`);
      if (this.app.vault.getAbstractFileByPath(dest)) { clashes.push(file.name); continue; }
      try {
        await this.app.fileManager.renameFile(file, dest);
        moved++;
      } catch (err) {
        reportError(`Couldn't move ${file.basename}`, err);
      }
    }
    const what = moved === 1 && files.length === 1 ? files[0].basename : plural(moved, 'file');
    if (moved) new Notice(`Moved ${what} → ${name}`);
    if (clashes.length) {
      new Notice(clashes.length === 1
        ? `A file named ${clashes[0]} already exists in ${name}.`
        : `${clashes.length} files weren't moved: ${name} already has files with those names.`);
    }
  }

  addTag(files, tagPath) {
    return addTagTo(this.app, files, tagPath);
  }

  /** Select a tag in the nav, opening its parents so it's in view. */
  revealTag(key) {
    if (!this.index.tagMap.has(key)) return;
    this.select({ type: 'tag', key });
  }

  /** Move files to the trash (system or .trash, per Obsidian's setting), after confirming. */
  confirmDelete(files) {
    const what = files.length === 1 ? `“${files[0].basename}”` : plural(files.length, 'file');
    new ConfirmModal(this.app, {
      title: `Delete ${what}?`,
      text: `${files.length === 1 ? 'It’ll' : 'They’ll'} be moved to the trash.`,
      action: 'Delete',
      onConfirm: async () => {
        for (const file of files) {
          try {
            await this.app.fileManager.trashFile(file);
          } catch (err) {
            reportError(`Couldn't delete ${file.basename}`, err);
          }
        }
      },
    }).open();
  }

  confirmDeleteTag(node) {
    const count = this.index.pathsUnder(node).size;
    const nested = node.children.size ? ' and the tags nested under it' : '';
    new ConfirmModal(this.app, {
      title: `Delete #${node.path}?`,
      text: `This removes #${node.path}${nested} from ${plural(count, 'note')}. The notes stay; where the tag is written in the text, the word stays and only the # goes.`,
      action: 'Delete',
      onConfirm: () => this.deleteTag(node),
    }).open();
  }

  /** Rewrite a tag (and its nested tags) in every note that has it, inline and in frontmatter. */
  async retagNotes(node, map) {
    const { metadataCache, vault, fileManager } = this.app;
    let changed = 0;
    let failed = 0;
    for (const file of this.filesAt(this.index.pathsUnder(node))) {
      if (file.extension !== 'md') continue;
      const cache = metadataCache.getFileCache(file);
      const dates = keepDates(file); // taken before the first write changes them
      try {
        let edited = false;
        if (cache?.tags?.some((t) => map(t.tag.slice(1)) !== null)) {
          await vault.process(file, (text) => {
            const next = rewriteInlineTags(text, cache.tags, map);
            edited = next !== text;
            return next;
          }, dates);
        }
        if (cache?.frontmatter && rewriteFrontmatterTags(structuredClone(cache.frontmatter), map)) {
          await fileManager.processFrontMatter(file, (fm) => {
            if (rewriteFrontmatterTags(fm, map)) edited = true;
          }, dates);
        }
        if (edited) changed++;
      } catch (err) {
        console.error(`Lynx: failed to update tags in ${file.path}`, err);
        failed++;
      }
    }
    return `${plural(changed, 'note')}${failed ? `; ${failed} failed (see console)` : ''}`;
  }

  /** Remove a tag (and its nested tags) from every note: frontmatter entries go, inline #tags become plain words. */
  async deleteTag(node) {
    const { key, path } = node;
    const summary = await this.retagNotes(node, (t) => retag(t, key, ''));

    // Forget preferences and expanded state for the deleted tags; move off the selection.
    const s = this.s;
    this.remapPreferences('tag', (k) => isTagOrChild(k, key) ? null : k);
    s.expandedTags = s.expandedTags.filter((k) => !isTagOrChild(k, key));
    if (s.selection?.type === 'tag' && isTagOrChild(s.selection.key, key)) s.selection = null;
    await this.plugin.applySettings();

    new Notice(`Deleted #${path} from ${summary}.`);
  }

  confirmHideFolder(folder) {
    new ConfirmModal(this.app, {
      title: `Hide “${folder.name}”?`,
      text: 'Lynx will stop showing this folder, its subfolders and their notes, including in tags and search. '
        + 'Nothing is deleted. To show it again, remove it under Settings → Lynx → Advanced.',
      action: 'Hide',
      onConfirm: () => {
        this.s.hiddenFolders.push(folder.path);
        this.plugin.applySettings({ reindex: true, refreshTab: true });
      },
    }).open();
  }

  /** Create a folder and expand its parent without changing the selected note list. */
  promptNewFolder(parent) {
    const { vault } = this.app;
    const dest = (name) => normalizePath(newFolderPath(parent.isRoot() ? '/' : parent.path, name));
    new RenameModal(this.app, {
      title: parent.isRoot() ? 'New folder' : `New folder in ${parent.name}`,
      value: '',
      submitText: 'Create',
      validate: (v) => {
        const err = folderNameError(v);
        if (err) return err;
        if (vault.getAbstractFileByPath(dest(v))) return 'A file or folder with that name already exists.';
        return null;
      },
      onSubmit: async (v) => {
        try {
          await vault.createFolder(dest(v));
        } catch (err) {
          reportError(`Couldn't create folder ${v}`, err);
          return;
        }
        if (!parent.isRoot() && !this.s.expandedFolders.includes(parent.path)) {
          this.s.expandedFolders.push(parent.path);
          this.plugin.saveSoon();
        }
        this.renderNav();
      },
    }).open();
  }

  promptRenameFolder(folder) {
    const { vault, fileManager } = this.app;
    const dest = (name) => normalizePath(folder.parent && !folder.parent.isRoot() ? `${folder.parent.path}/${name}` : name);
    new RenameModal(this.app, {
      title: 'Rename folder',
      value: folder.name,
      validate: (v) => {
        const err = folderNameError(v);
        if (err) return err;
        const existing = vault.getAbstractFileByPath(dest(v));
        if (existing && existing !== folder) return 'A file or folder with that name already exists.';
        return null;
      },
      onSubmit: async (v) => {
        try {
          await fileManager.renameFile(folder, dest(v));
        } catch (err) {
          reportError(`Couldn't rename ${folder.name}`, err);
        }
      },
    }).open();
  }

  promptRenameTag(node) {
    new RenameModal(this.app, {
      title: 'Rename tag',
      value: node.path,
      validate: (v) => {
        const err = tagNameError(v);
        if (err) return err;
        if (v.replace(/^#/, '').toLowerCase().startsWith(`${node.key}/`)) return 'A tag can’t be moved inside itself.';
        return null;
      },
      onSubmit: (v) => this.renameTag(node, v.replace(/^#/, '')),
    }).open();
  }

  /**
   * Rename a tag (and its nested tags) in every note that uses it: inline #tags
   * and frontmatter. Renaming onto an existing tag merges the two.
   */
  async renameTag(node, newPath) {
    const { key: oldKey, path: oldPath } = node;
    const map = (t) => retag(t, oldKey, newPath);
    const summary = await this.retagNotes(node, map);

    // Carry preferences, expanded state and the selection over to the new name.
    const s = this.s;
    const remap = (k) => map(k)?.toLowerCase() ?? null;
    this.remapPreferences('tag', (k) => remap(k) ?? k);
    s.expandedTags = [...new Set(s.expandedTags.map((k) => remap(k) ?? k))];
    const nextSel = s.selection?.type === 'tag' && remap(s.selection.key);
    if (nextSel) {
      s.selection = { type: 'tag', key: nextSel };
      // The index catches up as Obsidian re-reads the notes; keep this selection meanwhile.
      this.pendingTagKey = nextSel;
      window.setTimeout(() => { if (this.pendingTagKey === nextSel) this.pendingTagKey = null; }, 5000);
    }
    await this.plugin.applySettings();

    new Notice(`Renamed #${oldPath} → #${newPath} in ${summary}.`);
  }

  // ---------------- drag and drop ----------------

  makeDropTarget(el, effect, handler) {
    const accepts = (e) => e.dataTransfer && Array.from(e.dataTransfer.types).includes(DRAG_MIME);
    el.addEventListener('dragover', (e) => {
      if (!accepts(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = effect;
      el.addClass('is-drop-target');
    });
    el.addEventListener('dragleave', () => el.removeClass('is-drop-target'));
    el.addEventListener('drop', (e) => {
      el.removeClass('is-drop-target');
      if (!accepts(e)) return;
      e.preventDefault();
      let paths;
      try { paths = JSON.parse(e.dataTransfer.getData(DRAG_MIME)); } catch { return; }
      const files = this.filesAt(Array.isArray(paths) ? paths : [paths]);
      if (files.length) handler(files);
    });
  }

  // ---------------- note list ----------------

  applyGeometry() {
    this.geo = rowGeometry(this.s);
    this.contentEl.toggleClass('lynx-unified-sidebar', Platform.isMacOS && this.s.unifiedSidebar);
    this.contentEl.toggleClass('lynx-compact', this.s.density === 'compact');
    const set = (name, value) => this.contentEl.style.setProperty(`--lynx-${name}`, value);
    set('row-h', `${this.geo.rowH}px`);
    set('thumb', `${this.geo.thumb}px`);
    set('title-lines', String(layoutOf(this.s).titleLines));
    set('preview-lines', String(Math.max(1, layoutOf(this.s).previewLines)));
    for (const k of ['pad', 'gap', 'groupH', 'titleSize', 'titleLH', 'previewSize', 'previewLH', 'tagsSize', 'tagsH', 'tagIcon']) {
      set(k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`), `${G[k]}px`);
    }
    set('pad', `${this.geo.pad}px`);
  }

  sortMapEntry(selection) {
    if (selection.type === 'tag') return [this.s.tagSortOrders, selection.key];
    return [this.s.folderSortOrders, selection.type === 'all' ? '/' : selection.path];
  }

  sortOverride(selection) {
    if (!selection) return null;
    if (selection.type === 'untagged') return this.s.untaggedSortOrder;
    const [orders, name] = this.sortMapEntry(selection);
    return orders[name] ?? null;
  }

  currentSortOrder() {
    return this.sortOverride(this.s.selection) ?? this.s.sortOrder;
  }

  belongsToCollection(file) {
    if (!(file instanceof TFile)) return false;
    const sel = this.s.selection;
    if (sel?.type === 'all') return isListable(this.app, file) && !this.plugin.isHidden(file.path);
    if (sel?.type === 'folder') return file.parent?.path === sel.path && isListable(this.app, file);
    if (sel?.type === 'untagged') return this.index.untagged.has(file.path);
    if (sel?.type === 'tag') {
      return this.index.byFile.get(file.path)?.some(({ node }) => isTagOrChild(node.key, sel.key)) ?? false;
    }
    return false;
  }

  /** Check only changed files. Group headers and the end of the pins bound each sorted run. */
  listNeedsRebuild() {
    const sortOrder = this.currentSortOrder();
    const compare = fileComparator(sortOrder);
    const dates = this.s.groupBy === 'date';
    if (dates && this.listDay !== new Date().toDateString()) return true;
    let dateGroup;
    for (const path of this.dirty) {
      const file = this.app.vault.getAbstractFileByPath(path);
      const i = this.entryIndex.get(path);
      if (this.belongsToCollection(file) !== (i !== undefined)) return true;
      if (i === undefined) continue;
      const entry = this.entries[i];
      if (entry.file !== file) return true;
      if (dates && !entry.pinned) {
        dateGroup ??= makeDateGrouper();
        const time = sortOrder.startsWith('created-') ? file.stat.ctime : file.stat.mtime;
        if (dateGroup(time).key !== entry.groupKey) return true;
      }
      const prev = this.entries[i - 1];
      const next = this.entries[i + 1];
      if (prev?.file && prev.pinned === entry.pinned && compare(prev.file, file) > 0) return true;
      if (next?.file && next.pinned === entry.pinned && compare(file, next.file) > 0) return true;
    }
    return false;
  }

  refreshDirtyRows() {
    // Compact rows only show the title and pin, neither changes on a content edit.
    if (this.s.density === 'compact') return;
    for (const path of this.dirty) {
      const row = this.rendered.get(path);
      if (!row) continue;
      const entry = this.entries[this.entryIndex.get(path)];
      row.empty();
      this.fillRow(row, entry.file, entry.pinned);
    }
  }

  refreshList(force) {
    this.applyGeometry();
    this.listDay = this.s.groupBy === 'date' ? new Date().toDateString() : null;
    const sortOrder = this.currentSortOrder();
    this.entries = buildEntries(this.computeItems(sortOrder), this.s.groupBy, sortOrder, new Set(this.s.pinned));
    // Layout includes group headers. Keyboard navigation and selection skip them.
    this.items = [];
    this.paths = [];
    this.offsets = [];
    this.entryIndex.clear();
    let y = 0;
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i];
      this.entryIndex.set(e.key, i);
      this.offsets.push(y);
      if (e.kind === 'group') {
        y += G.groupH;
      } else {
        e.fileIndex = this.items.length;
        this.items.push(e.file);
        this.paths.push(e.key);
        y += this.geo.rowH;
      }
    }
    for (const p of this.picked) if (!this.entryIndex.has(p)) this.picked.delete(p);
    this.headerTitle.setText(this.selectionLabel());

    for (const [k, el] of this.rendered) {
      if (force || this.dirty.has(k) || !this.entryIndex.has(k)) { el.remove(); this.rendered.delete(k); }
    }
    this.spacer.style.height = `${y}px`;
    this.emptyEl.setText(this.items.length ? '' : 'No notes');
    this.emptyEl.toggle(this.items.length === 0);
    this.renderRows();
  }

  queueRender() {
    if (this.raf) return;
    this.raf = this.contentEl.win.requestAnimationFrame(() => { this.raf = 0; this.renderRows(); });
  }

  /** Index of the last entry starting at or above y. */
  entryAt(y) {
    let lo = 0;
    let hi = this.offsets.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.offsets[mid] <= y) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  /** Render only the entries in (or near) the viewport; everything else is removed. */
  renderRows() {
    const n = this.entries.length;
    const top = this.listScroll.scrollTop;
    const view = this.listScroll.clientHeight || 800;
    const over = this.geo.rowH * 3;
    const start = n ? this.entryAt(Math.max(0, top - over)) : 0;
    let end = start;
    while (end < n && this.offsets[end] < top + view + over) end++;

    const want = new Set();
    for (let i = start; i < end; i++) want.add(this.entries[i].key);
    for (const [k, el] of this.rendered) {
      if (!want.has(k)) { el.remove(); this.rendered.delete(k); }
    }

    const lit = this.highlighted();
    for (let i = start; i < end; i++) {
      const e = this.entries[i];
      let el = this.rendered.get(e.key);
      if (!el) {
        el = e.kind === 'group'
          ? this.spacer.createDiv({ cls: 'lynx-group', text: e.label })
          : this.createRow(e.file, e.pinned);
        this.rendered.set(e.key, el);
      }
      el.style.top = `${this.offsets[i]}px`;
      el.lynxIndex = i;
      if (e.kind === 'file') {
        el.toggleClass('is-active', lit.has(e.key));
        el.toggleClass('is-before-active', lit.has(this.entries[i + 1]?.key));
        el.toggleClass('is-group-end', this.entries[i + 1]?.kind === 'group');
      }
    }
  }

  fillRow(row, file, pinned) {
    const s = this.s;
    const inner = row.createDiv('lynx-row-inner');
    const text = inner.createDiv('lynx-row-text');
    const title = text.createDiv({ cls: 'lynx-row-title', text: file.basename });
    const lay = layoutOf(s);
    if (lay.previewLines > 0) this.fillPreview(file, text.createDiv('lynx-row-preview'));
    const tags = lay.showTags ? text.createDiv('lynx-row-tags') : null;
    if (pinned) {
      const pin = (tags || title).createSpan({ cls: 'lynx-row-pin', attr: { 'aria-label': 'Pinned', role: 'img' } });
      setIcon(pin, 'pin');
      if (!tags) title.prepend(pin);
    }
    if (tags) this.renderRowTags(file, tags);
    if (lay.showImages) this.renderThumb(file, inner);
  }

  createRow(file, pinned) {
    const row = this.spacer.createDiv('lynx-row');
    // On phones, long-press opens the menu and drag would fight scrolling.
    row.draggable = !Platform.isPhone;
    this.fillRow(row, file, pinned);

    // Hover comes from a real mouse only, so taps never leave a row "stuck" hovered.
    // Hovering also hides the separator above, which belongs to the previous row.
    const prevRow = () => {
      const prev = this.entries[row.lynxIndex - 1];
      return prev?.kind === 'file' ? this.rendered.get(prev.key) : null;
    };
    row.addEventListener('pointerenter', (e) => {
      if (e.pointerType !== 'mouse') return;
      row.addClass('is-hover');
      prevRow()?.addClass('is-before-hover');
    });
    row.addEventListener('pointerleave', () => {
      row.removeClass('is-hover');
      prevRow()?.removeClass('is-before-hover');
    });

    row.addEventListener('mouseover', (e) => {
      if (this.picked.size || e.buttons) return;
      this.app.workspace.trigger('hover-link', {
        event: e, source: HOVER_SOURCE, hoverParent: this, targetEl: row,
        linktext: file.path, sourcePath: file.path,
      });
    });

    row.addEventListener('click', (e) => this.onRowClick(file, e));
    row.addEventListener('auxclick', (e) => { if (e.button === 1) this.openFile(file, 'tab'); });
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (this.picked.size > 1 && this.picked.has(file.path)) this.filesMenu(e, this.pickedFiles());
      else {
        this.clearPicked();
        this.showFileMenu(e, file, (menu) => this.addPinItem(menu, [file]),
          (menu) => menu.addItem((i) => i.setTitle('Delete').setIcon('trash-2')
          .setWarning(true).onClick(() => this.confirmDelete([file]))));
      }
    });
    row.addEventListener('dragstart', (e) => {
      // Dragging a selected row carries the whole selection.
      const files = this.picked.has(file.path) ? this.pickedFiles() : [file];
      e.dataTransfer.setData(DRAG_MIME, JSON.stringify(files.map((f) => f.path)));
      e.dataTransfer.setData('text/plain', files.map((f) => this.app.fileManager.generateMarkdownLink(f, '')).join('\n'));
      e.dataTransfer.effectAllowed = 'copyMove';
      if (files.length > 1) this.setDragBadge(e, plural(files.length, 'file'));
    });
    return row;
  }

  /** A small "3 files" badge under the pointer instead of a snapshot of one row. */
  setDragBadge(e, text) {
    const badge = this.contentEl.doc.body.createDiv({ cls: 'lynx-drag-badge', text });
    e.dataTransfer.setDragImage(badge, -12, -12);
    window.setTimeout(() => badge.remove(), 0);
  }

  // ---------------- multi-select ----------------

  /** Position among notes only, excluding group headers. */
  fileIndex(path) {
    return this.entries[this.entryIndex.get(path)]?.fileIndex ?? -1;
  }

  rangeBetween(a, b) {
    const end = this.fileIndex(b);
    if (end < 0) return [];
    const start = this.fileIndex(a);
    if (start < 0) return [b];
    return this.paths.slice(Math.min(start, end), Math.max(start, end) + 1);
  }

  /** Highlight the requested preview even while Obsidian is opening it. */
  highlighted() {
    if (this.picked.size) return this.picked;
    const path = this.previewPath ?? this.activePath;
    return new Set(path ? [path] : []);
  }

  /** Selected files in list order. */
  pickedFiles() {
    return this.items.filter((f) => this.picked.has(f.path));
  }

  clearPicked() {
    if (!this.picked.size) return;
    this.picked.clear();
    this.renderRows();
  }

  /**
   * Click opens; Cmd/Ctrl-click adds or removes a row from the selection;
   * Shift-click selects the range from the last clicked row.
   */
  onRowClick(file, e) {
    if (e.shiftKey) {
      this.picked = new Set(this.rangeBetween(this.anchor ?? this.activePath, file.path));
      this.cursor = file.path;
    } else if (Keymap.isModifier(e, 'Mod')) {
      // Start from the open note, so Cmd-click on a second row selects both.
      if (!this.picked.size && this.activePath && this.entryIndex.has(this.activePath)) this.picked.add(this.activePath);
      if (this.picked.has(file.path)) this.picked.delete(file.path); else this.picked.add(file.path);
      this.anchor = this.cursor = file.path;
    } else {
      this.picked.clear();
      this.anchor = this.cursor = file.path;
      this.openFile(file, false);
      return;
    }
    this.renderRows();
  }

  renderRowTags(file, el) {
    fileTags(this.app, file).forEach((t) => {
      const span = el.createSpan('lynx-row-tag');
      setIcon(span.createSpan('lynx-row-tag-icon'), this.s.tagIcons[t.toLowerCase()] || DEFAULT_TAG_ICON);
      span.createSpan({ text: t.split('/').pop() });
    });
  }

  /** Thumbnail box: an image (shrunk when worth it) or, for other attachments, a type icon. */
  renderThumb(file, inner) {
    const thumb = thumbnailFor(this.app, file);
    if (!thumb) {
      if (file.extension === 'md') return;
      const box = inner.createDiv('lynx-row-thumb is-file');
      setIcon(box.createSpan('lynx-thumb-placeholder'), KIND_ICONS[fileKind(file.extension)]);
      return;
    }

    // Placeholder icon shows until the image loads, then the image fades in.
    // Images that load almost immediately (already cached) skip the fade.
    const box = inner.createDiv('lynx-row-thumb');
    setIcon(box.createSpan('lynx-thumb-placeholder'), 'image');
    const img = box.createEl('img', { attr: { decoding: 'async', draggable: 'false', alt: '' } });
    const born = performance.now();
    img.addEventListener('load', () => {
      if (performance.now() - born < 80) box.addClass('is-instant');
      box.addClass('is-loaded');
    });

    if (!thumb.file || !SCALABLE_EXTS.has(thumb.file.extension.toLowerCase())) {
      img.src = thumb.src;
      return;
    }
    const px = Math.round(this.geo.thumb * (window.devicePixelRatio || 1));
    const cache = this.plugin.thumbs;
    const ready = cache.peek(thumb.file, px);
    if (ready !== undefined) {
      img.src = ready ?? thumb.src;
      return;
    }
    cache.load(thumb.file, px, () => img.isConnected).then((url) => {
      if (url !== undefined && img.isConnected) img.src = url ?? thumb.src;
    });
  }

  fillPreview(file, el) {
    if (file.extension !== 'md') {
      // Attachments: type and size, e.g. "PDF · 1.2 MB".
      el.setText(`${file.extension.toUpperCase()} · ${formatSize(file.stat.size)}`);
      return;
    }
    const hit = lruGet(this.previewCache, file.path);
    if (hit && hit.mtime === file.stat.mtime) { el.setText(hit.text); return; }
    this.app.vault.cachedRead(file).then((raw) => {
      const text = extractPreview(raw, this.app.metadataCache.getFileCache(file));
      lruSet(this.previewCache, file.path, { mtime: file.stat.mtime, text }, MAX_PREVIEWS);
      if (el.isConnected) el.setText(text);
    }).catch(() => {});
  }

  async openFile(file, newLeaf, opts) {
    await this.app.workspace.getLeaf(newLeaf || false).openFile(file, opts);
    // On phones, close the sidebar drawer so the note is in view, like the core file explorer.
    if (Platform.isPhone) {
      const { leftSplit, rightSplit } = this.app.workspace;
      const root = this.leaf.getRoot();
      if (root === leftSplit || root === rightSplit) root.collapse();
    }
  }

  onFileOpen(file) {
    const { workspace } = this.app;
    const { autoReveal, showFolders, selection } = this.s;
    const collapsed = Platform.isMobile && this.leaf.getRoot().collapsed;
    const follow = autoReveal && file?.parent && file !== this.creatingNote &&
      workspace.layoutReady && workspace.getActiveFile() === file &&
      (collapsed || this.contentEl.isShown()) && isListable(this.app, file) && !this.plugin.isHidden(file.path);
    this.pendingReveal = null;
    if (follow && showFolders && selection?.type !== 'all' && !this.entryIndex.has(file.path)) {
      this.reveal(file);
    } else {
      this.setActive(file?.path ?? null, true);
    }
    // A hidden drawer may have zero height or lose its scroll position as it opens.
    if (follow && Platform.isMobile && (collapsed || !this.listScroll.clientHeight)) {
      this.pendingReveal = file.path;
    }
  }

  finishMobileReveal() {
    const path = this.pendingReveal;
    if (!path || !this.listScroll.clientHeight || !this.contentEl.isShown()) return;
    this.pendingReveal = null;
    const index = this.entryIndex.get(path);
    if (path !== this.activePath || index === undefined) return;
    this.scrollToSelection();
    this.ensureVisible(index);
  }

  setActive(path, scroll) {
    this.activePath = path;
    if (path && !this.picked.has(path)) {
      this.picked.clear();
      this.anchor = this.cursor = path;
    }
    const i = path ? this.entryIndex.get(path) ?? -1 : -1;
    if (scroll && i >= 0) this.ensureVisible(i); // re-renders
    else this.renderRows();
  }

  /** Scroll so entry i is fully visible. */
  ensureVisible(i) {
    const h = this.geo.rowH;
    const sc = this.listScroll;
    if (!sc.clientHeight) { this.renderRows(); return; }
    const top = this.offsets[i] + this.spacer.offsetTop; // offsetTop: the list's top inset
    if (top < sc.scrollTop) sc.scrollTop = top - this.spacer.offsetTop;
    else if (top + h > sc.scrollTop + sc.clientHeight) sc.scrollTop = top + h - sc.clientHeight;
    this.renderRows();
  }

  reveal(file) {
    if (!file?.parent || this.plugin.isHidden(file.path)) return;
    if (!this.s.showFolders) {
      this.showPane('list');
      this.setActive(file.path, true);
      return;
    }
    this.select(file.parent.isRoot() ? { type: 'all' } : { type: 'folder', path: file.parent.path });
    this.scrollToSelection();
    this.setActive(file.path, true);
  }

  scrollToSelection() {
    // Scroll only the folder tree, leaving the sidebar and editor focus alone.
    const row = this.navEl.querySelector('.lynx-nav-item.is-selected');
    this.scrollNavRow(row);
  }

  scrollNavRow(row) {
    if (row) {
      const bounds = this.navEl.getBoundingClientRect();
      const rect = row.getBoundingClientRect();
      if (rect.top < bounds.top) this.navEl.scrollTop += rect.top - bounds.top;
      else if (rect.bottom > bounds.bottom) this.navEl.scrollTop += rect.bottom - bounds.bottom;
    }
  }

  focusTree() {
    this.showPane('nav');
    this.navIndex = this.navRows.findIndex((row) => row.selected);
    if (this.navIndex < 0 && this.expandAncestors(this.s.selection)) {
      this.plugin.saveSoon();
      this.renderNav();
    }
    this.navEl.addClass('is-keyboard');
    this.navEl.focus({ preventScroll: true });
    this.markNavCursor();
  }

  markNavCursor() {
    this.navEl.querySelector('.is-keyboard-current')?.removeClass('is-keyboard-current');
    const row = this.navRows[Math.max(0, this.navIndex)];
    if (!row) return;
    row.item.addClass('is-keyboard-current');
    this.scrollNavRow(row.item);
  }

  focusList() {
    this.showPane('list');
    this.listScroll.addClass('is-keyboard');
    this.listScroll.focus({ preventScroll: true });
    const index = this.entryIndex.get(this.activePath);
    if (index !== undefined) this.ensureVisible(index);
  }

  focusEditor() {
    const workspace = this.app.workspace;
    const leaf = workspace.getMostRecentLeaf();
    if (leaf && leaf !== this.leaf) workspace.setActiveLeaf(leaf, { focus: true });
  }

  onNavKey(e) {
    if (e.target !== this.navEl || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (!['j', 'k', 'h', 'l', 'Enter', 'Escape', ' '].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') return this.focusEditor();
    this.navEl.addClass('is-keyboard');
    const rows = this.navRows;
    if (!rows.length) return;
    let i = Math.max(0, this.navIndex);
    const row = rows[i];
    if (e.key === ' ' || (e.key === 'h' && row.expanded) || (e.key === 'l' && row.hasChildren && !row.expanded)) {
      if (row.hasChildren) row.onToggle();
      return;
    }
    if (e.key === 'l' || e.key === 'Enter') {
      if (!row.collection) return row.onSelect();
      this.select(row.collection, 'nav');
      if (!this.items.length) return;
      this.focusList();
      if (!this.entryIndex.has(this.activePath)) return this.previewNote(this.paths[0]);
      return;
    }
    if (e.key === 'h') {
      if (!row.depth) return;
      while (i > 0 && rows[i].depth >= row.depth) i--;
    } else {
      i += e.key === 'j' ? 1 : -1;
    }
    if (!rows[i]) return;
    // Search is an action. Moving over it must not open the modal.
    this.navIndex = i;
    if (rows[i].collection) this.select(rows[i].collection, 'nav');
    this.markNavCursor();
  }

  async onListKey(e) {
    if (e.target !== this.listScroll || e.isComposing) return;
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
    if (plain && ['h', 'l', 'Enter', 'Escape', 'j', 'k'].includes(e.key)) {
      e.preventDefault();
      e.stopPropagation();
      if (this.previewTask && !['j', 'k'].includes(e.key)) await this.previewTask;
      if (e.key === 'Escape' && this.picked.size) return this.clearPicked();
      if (e.key === 'h') return this.focusTree();
      if (e.key === 'Escape') return this.focusEditor();
      if (e.key === 'l' || e.key === 'Enter') {
        if (this.items.length && !this.entryIndex.has(this.activePath)) {
          await this.openFile(this.items[0], false, { active: true });
        }
        return this.focusEditor();
      }
    }
    if (!this.items.length) return;
    const last = this.items.length - 1;
    const { paths } = this;
    if (e.key.toLowerCase() === 'a' && Keymap.isModifier(e, 'Mod')) {
      e.preventDefault();
      this.picked = new Set(paths);
      this.renderRows();
      return;
    }
    if (e.shiftKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      // Grow or shrink the selection from the anchor.
      e.preventDefault();
      this.anchor ??= this.activePath;
      const from = this.fileIndex(this.cursor ?? this.anchor);
      const to = Math.max(0, Math.min(last, from + (e.key === 'ArrowDown' ? 1 : -1)));
      this.cursor = paths[to];
      this.picked = new Set(this.rangeBetween(this.anchor, this.cursor));
      this.ensureVisible(this.entryIndex.get(this.cursor));
      return;
    }
    const cur = this.fileIndex(this.previewPath ?? this.activePath);
    const key = plain && e.key === 'j' ? 'ArrowDown' : plain && e.key === 'k' ? 'ArrowUp' : e.key;
    const next = {
      ArrowDown: Math.min(last, cur + 1),
      ArrowUp: Math.max(0, cur - 1),
      Home: 0,
      End: last,
    }[key];
    if (next === undefined) return;
    e.preventDefault();
    if (next === cur) return;
    return this.previewNote(paths[next]);
  }

  previewNote(path) {
    this.picked.clear();
    this.listScroll.addClass('is-keyboard');
    // Key repeats may arrive before the previous note finishes opening.
    this.previewPath = path;
    this.ensureVisible(this.entryIndex.get(path));
    this.previewTask ??= this.previewNotes();
    return this.previewTask;
  }

  async previewNotes() {
    try {
      while (this.previewPath) {
        const path = this.previewPath;
        const file = this.entries[this.entryIndex.get(path)]?.file;
        if (!file) break;
        await this.app.workspace.getLeaf(false).openFile(file, { active: false });
        if (this.previewPath !== path) continue;
        this.setActive(path, true);
        break;
      }
    } catch (err) {
      reportError("Couldn't open note", err);
    } finally {
      const restore = this.previewPath !== this.activePath;
      this.previewTask = null;
      this.previewPath = null;
      if (restore) this.renderRows();
    }
  }

  // ---------------- layout: side by side, or stacked when narrow ----------------

  /** Stack the panes when the list would be squeezed below MIN_LIST_WIDTH. */
  updateLayout() {
    const width = this.contentEl.clientWidth;
    if (!width) return; // hidden (e.g. collapsed sidebar): keep the current layout
    const single = width < this.s.navWidth + MIN_LIST_WIDTH;
    if (single === this.single) return;
    this.single = single;
    const root = this.contentEl;
    // Switch without the slide animation.
    root.addClass('is-swiping');
    root.toggleClass('is-single-pane', single);
    root.toggleClass('shows-list', single && this.pane === 'list');
    this.navEl.style.width = single ? '' : `${this.s.navWidth}px`;
    root.win.requestAnimationFrame(() => root.win.requestAnimationFrame(() => root.removeClass('is-swiping')));
    this.queueRender();
  }

  setupDivider(d) {
    this.registerDomEvent(d, 'pointerdown', (e) => {
      e.preventDefault();
      d.setPointerCapture(e.pointerId);
      const left = this.contentEl.getBoundingClientRect().left;
      const total = this.contentEl.clientWidth;
      const move = (ev) => {
        // Never drag the list narrower than the point where the panes would stack.
        const w = Math.round(Math.max(MIN_NAV_WIDTH, Math.min(total - MIN_LIST_WIDTH, ev.clientX - left)));
        this.navEl.style.width = `${w}px`;
        this.s.navWidth = w;
      };
      const up = () => {
        d.removeEventListener('pointermove', move);
        d.removeEventListener('pointerup', up);
        this.plugin.saveSoon();
      };
      d.addEventListener('pointermove', move);
      d.addEventListener('pointerup', up);
    });
  }

  showPane(pane) {
    this.pane = pane;
    if (!this.single) return;
    this.contentEl.toggleClass('shows-list', pane === 'list');
    if (pane === 'list') this.queueRender();
  }

  /** Swipe right on the note list to go back; the panes follow the finger. */
  setupSwipeBack(list) {
    let start = null; // {x, y, axis}
    const reset = () => {
      this.contentEl.removeClass('is-swiping');
      list.style.transform = '';
      this.navEl.style.transform = '';
      start = null;
    };
    this.registerDomEvent(list, 'touchstart', (e) => {
      if (e.touches.length !== 1 || !this.single || this.pane !== 'list') return;
      start = { x: e.touches[0].clientX, y: e.touches[0].clientY, axis: null };
    }, { passive: true });
    this.registerDomEvent(list, 'touchmove', (e) => {
      if (!start) return;
      const dx = e.touches[0].clientX - start.x;
      const dy = e.touches[0].clientY - start.y;
      if (!start.axis) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        start.axis = Math.abs(dx) > Math.abs(dy) && dx > 0 ? 'x' : 'y';
        if (start.axis === 'x') this.contentEl.addClass('is-swiping');
      }
      if (start.axis !== 'x') return;
      const d = Math.max(0, dx);
      list.style.transform = `translateX(${d}px)`;
      this.navEl.style.transform = `translateX(${-30 + (30 * d) / (list.clientWidth || 1)}%)`;
    }, { passive: true });
    this.registerDomEvent(list, 'touchend', (e) => {
      if (!start) return;
      const swiped = start.axis === 'x' && e.changedTouches[0].clientX - start.x > list.clientWidth * 0.3;
      reset();
      if (swiped) this.showPane('nav');
    });
    this.registerDomEvent(list, 'touchcancel', reset);
  }
}

// ======================================================================
// Settings tab
// ======================================================================

class LynxSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
    this.containerEl.addClass('lynx-settings');
    this.applyHidden = debounce(() => this.plugin.applySettings({ reindex: true }), 600, true);
  }

  // Obsidian's declarative settings: renders grouped rows under each heading.
  getSettingDefinitions() {
    const toggle = (name, key) => ({ name, control: { type: 'toggle', key } });
    const dropdown = (name, key, options) => ({ name, control: { type: 'dropdown', key, options } });
    return [
      {
        type: 'group',
        heading: 'Navigation',
        items: [
          toggle('Search', 'showSearch'),
          toggle('Folders', 'showFolders'),
          toggle('Tags', 'showNavTags'),
          toggle('Show carets', 'showCarets'),
          toggle('Show icons', 'showIcons'),
          ...(Platform.isMacOS ? [{
            ...toggle('Unified sidebar', 'unifiedSidebar'),
            desc: 'Extend Lynx into the title bar and hide sidebar tabs while both panes are visible.',
          }] : []),
          toggle('Automatically reveal active note', 'autoReveal'),
        ],
      },
      {
        type: 'group',
        heading: 'Notes list',
        items: [
          dropdown('Density', 'density', DENSITY_OPTIONS),
          dropdown('Sort by', 'sortOrder', SORT_OPTIONS),
          dropdown('Group by', 'groupBy', GROUP_OPTIONS),
        ],
      },
      {
        type: 'group',
        heading: 'Editor',
        items: [
          toggle('Tags', 'editorTags'),
          toggle('Links', 'editorLinks'),
          toggle('Properties', 'editorProps'),
        ],
      },
      // Appears once a folder has been hidden (right-click a folder). Emptying the field
      // keeps it on screen for now; it goes away the next time the tab is opened.
      ...(this.plugin.settings.hiddenFolders.length ? [{
        type: 'group',
        heading: 'Advanced',
        items: [{
          name: 'Hidden folders',
          desc: 'Also hidden from tags and search. One folder per line.',
          control: { type: 'textarea', key: 'hiddenFolders', placeholder: 'Example: attachments' },
        }],
      }] : []),
    ];
  }

  /** Re-read the definitions for the next visit, without redrawing under the user. */
  hide() {
    this.settingItems = this.getSettingDefinitions();
  }

  getControlValue(key) {
    const v = this.plugin.settings[key];
    if (key === 'hiddenFolders') return v.join('\n');
    return typeof v === 'number' ? String(v) : v; // dropdowns hold strings
  }

  async setControlValue(key, value) {
    if (key === 'hiddenFolders') {
      // Typing fires this on every keystroke: parse now, rescan once typing pauses.
      const paths = value.split('\n').map((p) => normalizePath(p.trim()).replace(/^\/+|\/+$/g, '')).filter(Boolean);
      this.plugin.settings.hiddenFolders = [...new Set(paths)];
      this.applyHidden();
      return;
    }
    this.plugin.settings[key] = typeof DEFAULT_SETTINGS[key] === 'number' ? Number(value) : value;
    await this.plugin.applySettings();
  }
}

// ======================================================================
// Plugin
// ======================================================================

module.exports = class LynxPlugin extends Plugin {
  async onload() {
    this.settings = await this.readSettings();
    const { vault } = this.app;
    const dir = this.manifest.dir ?? `${vault.configDir}/plugins/${this.manifest.id}`;
    try {
      this.altStyles = await vault.adapter.read(normalizePath(`${dir}/styles-alt.css`));
    } catch (err) {
      console.warn('Lynx Local: using base styles because styles-alt.css could not be read.', err);
    }
    this.saveSoon = debounce(() => this.saveSettings(), 500, true);
    this.registerEvent(vault.on('rename', (file, oldPath) => this.remapPins(oldPath, file.path)));
    this.registerEvent(vault.on('delete', (file) => this.remapPins(file.path, null)));
    this.thumbs = new ThumbnailCache(this.app);
    this.register(() => this.thumbs.clear());
    this.search = new SearchIndex(this.app, (p) => this.isHidden(p));
    this.search.attach(this);
    this.strips = new NoteStrips(this);
    this.strips.attach();

    this.registerView(VIEW_TYPE, (leaf) => new LynxView(leaf, this));
    // Lets the core Page Preview plugin show note previews when hovering list rows.
    this.registerHoverLinkSource(HOVER_SOURCE, { display: 'Lynx', defaultMod: true });
    this.settingTab = new LynxSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    this.addCommand({
      id: 'focus-notes-list', name: 'Focus notes list',
      callback: async () => (await this.activate(true))?.focusList(),
    });
    this.addCommand({
      id: 'focus-navigation-tree', name: 'Focus navigation tree',
      callback: async () => (await this.activate(true))?.focusTree(),
    });
    this.addCommand({ id: 'open', name: 'Open', callback: () => this.activate(true) });
    this.addCommand({ id: 'search', name: 'Search notes', callback: () => new SearchModal(this).open() });
    this.addCommand({
      id: 'reveal-active-file',
      name: 'Reveal active file',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        if (!checking) this.activate(true).then((view) => view?.reveal(file));
        return true;
      },
    });
  }

  /** Open on explicit enable only, so a closed sidebar stays closed across restarts. */
  onUserEnable() {
    this.app.workspace.onLayoutReady(() => this.activate(false));
  }

  async activate(reveal) {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getLeftLeaf(false);
      if (!leaf) return null;
      await leaf.setViewState({ type: VIEW_TYPE, active: reveal });
    }
    if (reveal) await workspace.revealLeaf(leaf);
    return leaf.view instanceof LynxView ? leaf.view : null;
  }

  /** Open a file through the Lynx view when there is one (it tidies up on phones). */
  async openFile(file, newLeaf) {
    const view = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0]?.view;
    if (view instanceof LynxView) return view.openFile(file, newLeaf);
    return this.app.workspace.getLeaf(newLeaf || false).openFile(file);
  }

  /** Track file and folder changes even while the sidebar is closed. */
  remapPins(oldPath, newPath) {
    const matches = (p) => p === oldPath || p.startsWith(oldPath + '/');
    if (!this.settings.pinned.some(matches)) return;
    this.settings.pinned = newPath === null
      ? this.settings.pinned.filter((p) => !matches(p))
      : [...new Set(this.settings.pinned.map((p) => matches(p) ? newPath + p.slice(oldPath.length) : p))];
    this.saveSoon();
  }

  async readSettings() {
    const data = (await this.loadData()) || {};
    const settings = structuredClone(DEFAULT_SETTINGS);
    // Only known keys, so retired settings drop out of data.json on next save.
    for (const key of Object.keys(settings)) if (key in data) settings[key] = data[key];
    // Keep an existing Untagged selection visible on the first run after nesting it.
    if (!('notesExpanded' in data) && settings.selection?.type === 'untagged') settings.notesExpanded = true;
    // Folder and tag names such as "constructor" must not resolve to inherited properties.
    for (const key of ['tagIcons', 'folderIcons', 'tagSortOrders', 'folderSortOrders']) {
      settings[key] = Object.assign(Object.create(null), settings[key]);
    }
    return settings;
  }

  /** Apply synced preferences without sending them back or moving this device's sidebar. */
  async onExternalSettingsChange() {
    try {
      const incoming = await this.readSettings();
      const current = this.settings;
      for (const key of ['selection', 'notesExpanded', 'expandedFolders', 'expandedTags', 'navWidth']) {
        incoming[key] = current[key];
      }
      if (JSON.stringify(incoming) === JSON.stringify(current)) return;
      const reindex = JSON.stringify(incoming.hiddenFolders) !== JSON.stringify(current.hiddenFolders);
      this.settings = incoming;
      this.refreshSettings({ reindex, refreshTab: true });
    } catch (err) {
      reportError("Couldn't refresh synced settings", err);
    }
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  isHidden(path) {
    return isHiddenPath(this.settings.hiddenFolders, path);
  }

  /** Save, then redraw every Lynx view with the new settings. `reindex` rescans tags too. */
  async applySettings(options) {
    await this.saveSettings();
    this.refreshSettings(options);
  }

  refreshSettings({ reindex = false, refreshTab = false } = {}) {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (!(leaf.view instanceof LynxView)) continue;
      if (reindex) leaf.view.needFullIndex = true;
      leaf.view.refresh(true);
    }
    this.strips.refreshAll();
    // Obsidian re-reads a settings tab's values only on update(), so refresh it when
    // something other than its own field changed them. Not while typing in it.
    if (refreshTab) this.settingTab.update();
  }
};

/* nosourcemap */
