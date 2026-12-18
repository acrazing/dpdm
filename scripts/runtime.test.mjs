import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseCircular, parseDependencyTree } from '../lib/index.js';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../lib/bin/dpdm.js', import.meta.url));

async function withProject(createFiles, run) {
  const cwd = await realpath(
    await mkdtemp(path.join(tmpdir(), 'dpdm-runtime-')),
  );
  try {
    for (const [name, content] of Object.entries(createFiles(cwd))) {
      const filename = path.join(cwd, name);
      await mkdir(path.dirname(filename), { recursive: true });
      await writeFile(filename, content);
    }
    await run(cwd);
    await assert.rejects(access(path.join(cwd, 'executed')), {
      code: 'ENOENT',
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

function executionSentinel(cwd) {
  return `process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(path.join(cwd, 'executed'))}, 'executed'); throw new Error('Analysis must not execute input modules');`;
}

async function analyzeCli(cwd, entry, flags = []) {
  const output = path.join(cwd, 'result.json');
  await assert.rejects(
    execute(process.execPath, [
      cli,
      '--cwd',
      cwd,
      '--output',
      output,
      '--no-progress',
      '--no-tree',
      '--no-warning',
      '--no-circular',
      '--exit-code',
      'circular:7',
      ...flags,
      entry,
    ]),
    { code: 7, stdout: '', stderr: '' },
  );
  return JSON.parse(await readFile(output, 'utf8'));
}

it('resolves package imports and cycles with the built API and native CLI', async () => {
  await withProject(
    (cwd) => {
      const sentinel = executionSentinel(cwd);
      return {
        'package.json': JSON.stringify({
          type: 'module',
          imports: {
            '#exact': './src/b',
            '#lib/*': './src/lib/*',
            '#directory': './src/directory',
            '#conditional': {
              import: './src/conditions/import',
              require: './src/conditions/require',
            },
          },
        }),
        'src/a.js': [
          "import { b } from '#exact';",
          "import '#lib/extra';",
          "import '#directory';",
          "import '#conditional';",
          "require('#conditional');",
          'export const a = () => b();',
          sentinel,
        ].join('\n'),
        'src/b.js': `import { a } from './a.js'; export const b = () => a(); ${sentinel}`,
        'src/lib/extra.js': sentinel,
        'src/directory/index.js': sentinel,
        'src/conditions/import.js': sentinel,
        'src/conditions/require.cjs': sentinel,
      };
    },
    async (cwd) => {
      const tree = await parseDependencyTree('src/a.js', { cwd });
      assert.deepEqual(
        tree['src/a.js'].map(({ request, kind, id }) => [request, kind, id]),
        [
          ['#exact', 'StaticImport', 'src/b.js'],
          ['#lib/extra', 'StaticImport', 'src/lib/extra.js'],
          ['#directory', 'StaticImport', 'src/directory/index.js'],
          ['#conditional', 'StaticImport', 'src/conditions/import.js'],
          ['#conditional', 'CommonJS', 'src/conditions/require.cjs'],
        ],
      );
      assert.deepEqual(parseCircular(tree), [['src/a.js', 'src/b.js']]);
      const output = await analyzeCli(cwd, 'src/a.js');
      assert.deepEqual(output.tree, tree);
      assert.deepEqual(output.circulars, [['src/a.js', 'src/b.js']]);
    },
  );
});

for (const enableComments of [false, true]) {
  it(`keeps TypeScript runtime cycles with -T and enableComments=${enableComments}`, async () => {
    await withProject(
      (cwd) => {
        const sentinel = executionSentinel(cwd);
        return {
          'src/a.ts': [
            "import { Shape } from './types';",
            "import { b } from './b';",
            '// @dpdm-ignore',
            "import './ignored';",
            'export const identity = <T>(value: T) => value;',
            'export const cast = <Shape>{ value: 1 };',
            'export const a = () => b();',
            sentinel,
          ].join('\n'),
          'src/b.ts': `import { a } from './a'; export const b = () => a(); ${sentinel}`,
          'src/types.ts': `export interface Shape { value: number } ${sentinel}`,
          'src/ignored.ts': sentinel,
        };
      },
      async (cwd) => {
        const output = await analyzeCli(cwd, 'src/a.ts', [
          '-T',
          ...(enableComments ? ['--enable-comments'] : []),
        ]);
        assert.deepEqual(
          output.tree['src/a.ts'].map(({ id }) => id),
          enableComments ? ['src/b.ts'] : ['src/b.ts', 'src/ignored.ts'],
        );
        assert.equal(output.tree['src/types.ts'], undefined);
        assert.deepEqual(output.circulars, [['src/a.ts', 'src/b.ts']]);
      },
    );
  });
}
