// PostToolUse hook: lint one file after Claude edits it, and report errors back.
// Claude Code sends the tool call as JSON on stdin; the path is tool_input.file_path.
// It does not reformat: the repository is not Prettier-clean.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let path = '';
try {
  path = JSON.parse(readFileSync(0, 'utf8')).tool_input?.file_path ?? '';
} catch {
  process.exit(0);
}
if (!/\.(ts|tsx|mts|mjs|js|jsx)$/.test(path)) process.exit(0);

const root = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
const result = spawnSync(
  process.execPath,
  [join(root, 'node_modules/eslint/bin/eslint.js'), '--quiet', '--no-warn-ignored', path],
  { cwd: root, encoding: 'utf8' },
);
if (result.status === 1) {
  console.error(result.stdout);
  process.exit(2); // shows the errors to Claude
}
