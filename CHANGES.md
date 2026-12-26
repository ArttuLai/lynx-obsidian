# Lynx Local

Forked from v0.1.4 [wockerwalker/lynx-obsidian](https://github.com/wockerwalker/lynx-obsidian)

## Changes

- In the focused notes list, press `gg` to preview the first note or `G` to preview the last.

- Renaming a tag into an existing tag asks for confirmation and lists matching nested tags and the number of affected notes.

- **New note** uses Obsidian’s default template. Creating a note from a tag adds it alongside the template’s existing tags.

- Requires Obsidian 1.16.1 or later. Notes, multi-selections and folders now use Obsidian’s native Delete action and confirmation preference. Deleting the selected folder still returns the list to Notes.

- The notes list header shows the selected collection’s icon beside its name when **Show icons** is enabled.

- On macOS, **Unified sidebar** uses the window’s full height when both Lynx panes are visible. Switch to another sidebar view or turn it off under Navigation to restore the native tabs.

- **Notes** is always available. Expand it to show **Untagged**, even when empty. Notes follows the same mouse, touch and keyboard controls as folders.

- Tag rename and deletion notices count only notes whose tags actually changed.
- A slow keyboard preview no longer pulls focus back to the notes list after you click away.
- Renaming a folder now saves updated selection, expansion and hidden folder paths even without custom icons or sorting.

- Folder and tag icons now work with names like `constructor` and `__proto__`.
- Pressing `h` in the notes list returns to the selected collection, including nested tags. Use **Reveal active file** to jump to the note’s folder.
- Bind **Focus notes list** and **Focus navigation tree** in Hotkeys. Use `j` and `k` for live previews, `h` and `l` to navigate between panes, and Escape to return to the editor.
- Entering a collection from the tree selects the active note if present or previews the first note. Empty collections keep focus in the tree.
- **Notes** and Search align with the top-level icons. Adjust the space between sections with `--lynx-nav-section-gap` in `styles-alt.css`. Right-click or long-press **Notes** to create a top-level folder.
- **Automatically reveal active note** opens the parent folder when a note is outside the current list. **Notes** stays selected until you change it or use **Reveal active file**. On mobile, the drawer stays closed and scrolls to the active note when reopened. Disable automatic reveal under Navigation.
- The New folder, Rename folder and Rename tag dialogs use Cancel as their only close button. On phones, they float above the keyboard.
- Pin one or more notes to the top of every list they belong to. Pins follow each list’s sort order and show an accent-colored pin before the tags or, in Compact mode, before the title.
- Customize spacing, icons and note list styling in `styles-alt.css`. Adjust `--lynx-selection-background` and `--lynx-keyboard-background` for inactive and keyboard selections. Reload Lynx Local after editing.
- Tap the caret or icon to expand or collapse a folder or tag with children. Tap its label to open the note list. Sibling labels stay aligned even when a row has no caret.
- In Navigation settings, toggle **Show carets** and **Show icons** independently for both folders and tags.
- Change default folder icon.
- Right-click or long-press a folder, **Notes**, a tag, or Untagged and choose **Sort by** to set its note order. Choose **Default** to follow the global sort setting.
- Synced preferences, including folder and tag sort orders, update open sidebars without changing the current selection, expansion state or pane width.

## Upstream

Last reviewed upstream release: 0.1.6

- Ported [upstream PR #13](https://github.com/wockerwalker/lynx-obsidian/pull/13). Right-click or long-press a folder or **Notes** and choose **New folder**.
- Adopted the 0.1.5 tag timestamp fix. Tag edits advance modification time by up to two seconds to help sync tools detect changes.
- Adopted the 0.1.5 sidebar lifecycle fix. Lynx opens when enabled and stays closed across restarts if you close it.
