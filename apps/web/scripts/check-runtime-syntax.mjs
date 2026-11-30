import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

let failed = false;
function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.mjs'))) {
      const result = spawnSync(process.execPath, ['--check', path], { stdio: 'inherit' });
      if (result.error || result.status !== 0) { console.error('Syntax check failed:', path); failed = true; }
    }
  }
}
for (const dir of ['functions', 'workers', 'elementera-mcp/deploy-pages']) walk(dir);
const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts;
const listed = new Set(Object.values(scripts).flatMap(s => s.split(/\s+/).filter(word => word.startsWith('tests/') && word.endsWith('.test.mjs')).map(word => word.slice(6))));
for (const file of readdirSync('tests').filter(f => f.endsWith('.test.mjs'))) {
  if (!listed.has(file)) { console.error('Test absent from npm scripts:', file); failed = true; }
}
if (failed) process.exitCode = 1;
