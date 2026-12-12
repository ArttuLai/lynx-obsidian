import { defineConfig, globalIgnores } from 'eslint/config';
import obsidianmd from 'eslint-plugin-obsidianmd';

// main.js is hand-written (no build step), so it is linted as source; Obsidian loads it as CommonJS.
export default defineConfig([
  globalIgnores(['node_modules', 'images']),
  ...obsidianmd.configs.recommended,
  { files: ['main.js'], languageOptions: { globals: { module: 'writable', exports: 'writable' } } },
]);
