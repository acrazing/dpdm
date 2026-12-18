import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const cli = path.join(import.meta.dirname, 'dpdm.ts');
const fixture = path.join(
  import.meta.dirname,
  '../../fixtures/parser/monorepo',
);

describe('CLI', () => {
  it('writes formatted JSON output into missing parent directories', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'dpdm-output-'));
    const filename = path.join(cwd, 'nested/output/result.json');
    try {
      await execute(process.execPath, [
        '--import',
        'tsx',
        cli,
        '--cwd',
        fixture,
        '--output',
        filename,
        '--no-tree',
        '--no-warning',
        '--no-circular',
        'packages/shared/src/index.ts',
      ]);

      const text = await readFile(filename, 'utf8');
      expect(JSON.parse(text)).toMatchObject({
        entries: ['packages/shared/src/index.ts'],
        tree: {
          'packages/shared/src/index.ts': [
            { request: './dep', id: 'packages/shared/src/dep.ts' },
          ],
        },
        circulars: [],
      });
      expect(text).toContain('\n  "entries": [\n');
      expect(text.endsWith('\n')).toBe(true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
