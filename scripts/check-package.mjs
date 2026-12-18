import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(
  await readFile(path.join(root, 'package.json'), 'utf8'),
);
const [packed] = JSON.parse(
  execSync('npm pack --dry-run --ignore-scripts --json', {
    cwd: root,
    encoding: 'utf8',
  }),
);
const files = new Set(packed.files.map((file) => file.path));

for (const filename of [
  manifest.main,
  manifest.types,
  ...Object.values(manifest.bin),
]) {
  assert(files.has(filename), `Missing package entry: ${filename}`);
}
for (const filename of files) {
  assert(!filename.includes('.spec.'), `Test file in package: ${filename}`);
  if (!filename.endsWith('.js.map')) {
    continue;
  }
  const map = JSON.parse(await readFile(path.join(root, filename), 'utf8'));
  for (const [index, source] of map.sources.entries()) {
    if (map.sourcesContent?.[index] != null) {
      continue;
    }
    const sourcePath = path
      .relative(root, path.resolve(root, path.dirname(filename), source))
      .split(path.sep)
      .join('/');
    assert(files.has(sourcePath), `Missing source map source: ${sourcePath}`);
  }
}
console.log(
  `Package checked: ${files.size} files, ${(packed.unpackedSize / 1024).toFixed(1)} KiB unpacked`,
);
