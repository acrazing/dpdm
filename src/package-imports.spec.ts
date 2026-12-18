import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseDependencyTree } from './parser.js';
import { defaultOptions, parseCircular, simpleResolver } from './utils.js';

async function withProject(
  files: Record<string, string>,
  run: (cwd: string) => Promise<void>,
) {
  const cwd = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'dpdm-package-imports-')),
  );
  try {
    for (const [name, content] of Object.entries(files)) {
      const filename = path.join(cwd, name);
      await fs.mkdir(path.dirname(filename), { recursive: true });
      await fs.writeFile(filename, content);
    }
    await run(cwd);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
}

describe('package imports', () => {
  it.each([
    { name: 'plain JS', type: undefined, compilerOptions: undefined },
    { name: 'ESM JS', type: 'module', compilerOptions: undefined },
    {
      name: 'legacy Node resolution',
      type: undefined,
      compilerOptions: { module: 'commonjs', moduleResolution: 'node' },
    },
    {
      name: 'NodeNext',
      type: 'module',
      compilerOptions: { module: 'nodenext', moduleResolution: 'nodenext' },
    },
    {
      name: 'Bundler',
      type: 'module',
      compilerOptions: { module: 'esnext', moduleResolution: 'bundler' },
    },
  ])(
    'detects cycles through extensionless aliases in $name',
    async ({ type, compilerOptions }) => {
      await withProject(
        {
          'package.json': JSON.stringify({
            name: 'package-imports',
            type,
            imports: {
              '#lib/*': './src/lib/*',
              '#lib/nested/*': './src/special/*.js',
              '#config': './src/config.js',
              '#external': 'external-package',
            },
          }),
          ...(compilerOptions
            ? { 'tsconfig.json': JSON.stringify({ compilerOptions }) }
            : {}),
          'src/index.js': [
            "export * from '#lib/a';",
            "export * from '#lib/dir';",
            "export * from '#lib/nested/other';",
            "export * from '#config';",
            "import '#external';",
          ].join('\n'),
          'src/lib/a.js': "import '#lib/b';",
          'src/lib/b.js': "import '#lib/a';",
          'src/lib/dir/index.js':
            "throw new Error('do not execute directory');",
          'src/special/other.js': "throw new Error('do not execute pattern');",
          'src/config.js': "throw new Error('do not execute config');",
          'node_modules/external-package/package.json': JSON.stringify({
            main: './index.js',
          }),
          'node_modules/external-package/index.js':
            "throw new Error('do not execute external');",
        },
        async (cwd) => {
          const tree = await parseDependencyTree('src/index.js', { cwd });
          expect(tree['src/index.js']?.map(({ id }) => id)).toEqual([
            'src/lib/a.js',
            'src/lib/dir/index.js',
            'src/special/other.js',
            'src/config.js',
            'node_modules/external-package/index.js',
          ]);
          expect(parseCircular(tree)).toEqual([
            ['src/lib/a.js', 'src/lib/b.js'],
          ]);
        },
      );
    },
  );

  it('uses import, require and custom conditions for extensionless runtime targets', async () => {
    await withProject(
      {
        'package.json': JSON.stringify({
          type: 'module',
          imports: {
            '#value': {
              types: './types/value.d.ts',
              development: {
                import: './src/development-import',
                require: './src/development-require',
              },
              import: './src/default-import',
              require: './src/default-require',
            },
          },
        }),
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            module: 'nodenext',
            moduleResolution: 'nodenext',
            customConditions: ['development'],
          },
        }),
        'src/index.mjs': "import '#value'; require('#value');",
        'types/value.d.ts': 'export declare const value: number;',
        'src/development-import.js':
          "throw new Error('do not execute import');",
        'src/development-require.cjs':
          "throw new Error('do not execute require');",
        'src/default-import.js': 'export const value = 1;',
        'src/default-require.cjs': 'module.exports = 2;',
      },
      async (cwd) => {
        const tree = await parseDependencyTree('src/index.mjs', { cwd });
        expect(tree['src/index.mjs']?.map(({ id }) => id)).toEqual([
          'src/development-import.js',
          'src/development-require.cjs',
        ]);
      },
    );
  });

  it.each(['import', 'require'] as const)(
    'supports public simpleResolver package imports in %s mode',
    async (mode) => {
      await withProject(
        {
          'package.json': JSON.stringify({ imports: { '#lib/*': './src/*' } }),
          'src/value.js': 'export const value = 1;',
          'src/directory/index.js': 'export const directory = 1;',
        },
        async (cwd) => {
          expect(
            await simpleResolver(
              cwd,
              '#lib/value',
              defaultOptions.extensions,
              mode,
            ),
          ).toBe(path.join(cwd, 'src/value.js'));
          expect(
            await simpleResolver(
              cwd,
              '#lib/directory',
              defaultOptions.extensions,
              mode,
            ),
          ).toBe(path.join(cwd, 'src/directory/index.js'));
        },
      );
    },
  );

  it('retains native array selection and authoritative blocked targets', async () => {
    await withProject(
      {
        'package.json': JSON.stringify({
          imports: {
            '#skip-invalid': ['../outside.js', './src/value'],
            '#first-missing': ['./src/missing', './src/value.js'],
            '#skip-null': [null, './src/value'],
            '#blocked': null,
            '#invalid': './src/../value.js',
            '#browser': { browser: './src/value.js' },
            '#types-first': {
              types: './src/type-implementation.js',
              default: './src/value.js',
            },
            '#builtin': 'node:fs',
            '#bare-builtin': 'fs',
            '#source': './src/source.js',
            '#*': './src/*.js',
          },
        }),
        'src/index.mjs': [
          '#skip-invalid',
          '#first-missing',
          '#skip-null',
          '#blocked',
          '#invalid',
          '#browser',
          '#unknown',
          '#types-first',
          '#builtin',
          '#bare-builtin',
          '#source',
        ]
          .map((request) => `import '${request}';`)
          .join('\n'),
        'src/value.js': "throw new Error('do not execute target');",
        'value.js': "throw new Error('do not execute invalid target');",
        'src/blocked.js': "throw new Error('do not bypass null');",
        'src/browser.js': "throw new Error('do not bypass conditions');",
        'src/invalid.js': "throw new Error('do not bypass invalid target');",
        'src/type-implementation.js': "throw new Error('do not choose types');",
        'src/source.ts': 'export const source: number = 1;',
      },
      async (cwd) => {
        for (const request of ['#skip-invalid', '#skip-null']) {
          expect(
            await simpleResolver(cwd, request, defaultOptions.extensions),
          ).toBe(path.join(cwd, 'src/value.js'));
        }
        for (const request of [
          '#first-missing',
          '#blocked',
          '#invalid',
          '#browser',
          '#unknown',
        ]) {
          expect(
            await simpleResolver(cwd, request, defaultOptions.extensions),
          ).toBeNull();
        }
        const tree = await parseDependencyTree('src/index.mjs', { cwd });
        expect(tree['src/index.mjs']?.map(({ id }) => id)).toEqual([
          'src/value.js',
          null,
          'src/value.js',
          null,
          null,
          null,
          null,
          'src/value.js',
          null,
          'node:fs',
          'src/source.ts',
        ]);
      },
    );
  });

  it('does not inherit imports from an outer package scope', async () => {
    await withProject(
      {
        'package.json': JSON.stringify({ imports: { '#outer': './outer.js' } }),
        'outer.js': 'export const outer = 1;',
        'nested/package.json': JSON.stringify({ name: 'nested' }),
      },
      async (cwd) => {
        expect(
          await simpleResolver(
            path.join(cwd, 'nested'),
            '#outer',
            defaultOptions.extensions,
          ),
        ).toBeNull();
      },
    );
  });

  it.each([undefined, false])(
    'preserves explicit paths and runtime fallback with resolvePackageJsonImports=%s',
    async (resolvePackageJsonImports) => {
      await withProject(
        {
          'package.json': JSON.stringify({
            type: 'module',
            imports: { '#alias': null, '#fallback': './src/runtime' },
          }),
          'tsconfig.json': JSON.stringify({
            compilerOptions: {
              module: 'nodenext',
              moduleResolution: 'nodenext',
              resolvePackageJsonImports,
              paths: {
                '#alias': ['./src/alias.ts'],
                '#fallback': ['./src/missing.ts'],
              },
            },
          }),
          'src/index.mjs': "import '#alias'; import '#fallback';",
          'src/alias.ts': 'export const alias = 1;',
          'src/runtime.js': "throw new Error('do not execute fallback');",
        },
        async (cwd) => {
          const tree = await parseDependencyTree('src/index.mjs', { cwd });
          expect(tree['src/index.mjs']?.map(({ id }) => id)).toEqual([
            'src/alias.ts',
            'src/runtime.js',
          ]);
        },
      );
    },
  );
});
