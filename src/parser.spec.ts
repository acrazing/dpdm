/*!
 * Copyright 2019 acrazing <joking.young@gmail.com>. All rights reserved.
 * @since 2026-05-09 14:35:00
 */

import fs from 'node:fs/promises';
import os from 'os';
import path from 'path';
import { DependencyKind } from './consts.js';
import { API } from 'typescript/async';
import {
  parseDependencyTree,
  parseDependencyTreeWithEntries,
} from './parser.js';
import {
  groupCircularsByPackage,
  groupDependencyTreeByPackage,
  groupEntriesByPackage,
  parseCircular,
} from './utils.js';

async function withProject(
  files: Record<string, string>,
  run: (cwd: string) => Promise<void>,
): Promise<void> {
  const cwd = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'dpdm-parser-')),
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

describe('parser', () => {
  const fixture = path.join(import.meta.dirname, '../fixtures/parser/monorepo');

  it.each(['mts', 'cts'])(
    'parses .%s imports and removes type dependencies only when transforming',
    async (extension) => {
      await withProject(
        {
          [`src/entry.${extension}`]: [
            `import type { Shape } from './types.${extension}';`,
            `import { value } from './runtime.${extension}';`,
            'export const result: Shape = value;',
          ].join('\n'),
          [`src/types.${extension}`]: 'export type Shape = number;',
          [`src/runtime.${extension}`]: 'export const value = 1;',
        },
        async (cwd) => {
          const entry = `src/entry.${extension}`;
          const original = await parseDependencyTree(entry, { cwd });
          expect(original[entry]?.map((dep) => dep.id)).toEqual([
            `src/types.${extension}`,
            `src/runtime.${extension}`,
          ]);
          const transformed = await parseDependencyTree(entry, {
            cwd,
            transform: true,
          });
          expect(transformed[entry]?.map((dep) => dep.id)).toEqual([
            `src/runtime.${extension}`,
          ]);
        },
      );
    },
  );

  for (const [syntax, statements] of [
    [
      'generic arrow functions',
      [
        'export const identity = <T>(value: T) => value;',
        'Object.assign(window as any, { rename: A, B });',
      ],
    ],
    [
      'angle-bracket assertions',
      ['Object.assign(<any>window, { rename: A, B });'],
    ],
  ] as const) {
    it.each([
      [false, false],
      [false, true],
      [true, false],
      [true, true],
    ])(
      `keeps dependencies and cycles around ${syntax} with transform=%s, enableComments=%s`,
      async (transform, enableComments) => {
        await withProject(
          {
            'src/a.ts': [
              "import { b } from './b';",
              "import * as A from './namespace-a';",
              "import * as B from './namespace-b';",
              "import { Shape } from './types';",
              ...statements,
              'export const a: () => Shape = () => b();',
              "const required = require('./required');",
              "const lazy = import('./dynamic');",
              '// @dpdm-ignore',
              "const ignored = require('./ignored');",
            ].join('\n'),
            'src/b.ts': "import { a } from './a'; export const b = () => a();",
            'src/namespace-a.ts': 'export const example = 1;',
            'src/namespace-b.ts': 'export const example = 2;',
            'src/types.ts': 'export type Shape = number;',
            'src/required.ts': 'export const required = 1;',
            'src/dynamic.ts': 'export const dynamic = 1;',
            'src/ignored.ts': 'export const ignored = 1;',
          },
          async (cwd) => {
            const tree = await parseDependencyTree('src/a.ts', {
              cwd,
              transform,
              enableComments,
            });
            expect(
              tree['src/a.ts']?.map(({ request, kind }) => [request, kind]),
            ).toEqual([
              ['./b', DependencyKind.StaticImport],
              ['./namespace-a', DependencyKind.StaticImport],
              ['./namespace-b', DependencyKind.StaticImport],
              ...(transform ? [] : [['./types', DependencyKind.StaticImport]]),
              ['./required', DependencyKind.CommonJS],
              ['./dynamic', DependencyKind.DynamicImport],
              ...(enableComments
                ? []
                : [['./ignored', DependencyKind.CommonJS]]),
            ]);
            expect(parseCircular(tree)).toEqual([['src/a.ts', 'src/b.ts']]);
          },
        );
      },
    );
  }

  it.each(['tsx', 'jsx'])(
    'keeps JSX component imports and following dependencies in .%s files',
    async (extension) => {
      await withProject(
        {
          [`src/entry.${extension}`]: [
            "import { View } from './component';",
            'export const view = <View />;',
            "const following = require('./following');",
          ].join('\n'),
          'src/component.js': 'export const View = () => null;',
          'src/following.js': 'export const following = 1;',
        },
        async (cwd) => {
          for (const transform of extension === 'tsx'
            ? [false, true]
            : [false]) {
            for (const enableComments of [false, true]) {
              const entry = `src/entry.${extension}`;
              const tree = await parseDependencyTree(entry, {
                cwd,
                transform,
                enableComments,
              });
              expect(tree[entry]).toMatchObject([
                { kind: DependencyKind.StaticImport, id: 'src/component.js' },
                { kind: DependencyKind.CommonJS, id: 'src/following.js' },
              ]);
            }
          }
        },
      );
    },
  );

  it.each([false, true])(
    'preserves dependency kinds and dynamic-import filtering in transformed .cts with enableComments=%s',
    async (enableComments) => {
      await withProject(
        {
          'src/entry.cts': [
            "import { value } from './runtime.cjs';",
            'export { value };',
            "export const lazy = import('./lazy.mjs');",
          ].join('\n'),
          'src/runtime.cjs': 'exports.value = 1;',
          'src/lazy.mjs': 'export const lazy = 1;',
        },
        async (cwd) => {
          const options = { cwd, transform: true, enableComments };
          const tree = await parseDependencyTree('src/entry.cts', options);
          expect(tree['src/entry.cts']).toMatchObject([
            { kind: DependencyKind.StaticImport, id: 'src/runtime.cjs' },
            { kind: DependencyKind.DynamicImport, id: 'src/lazy.mjs' },
          ]);
          const skipped = await parseDependencyTree('src/entry.cts', {
            ...options,
            skipDynamicImports: true,
          });
          expect(skipped['src/entry.cts']).toMatchObject([
            { kind: DependencyKind.StaticImport, id: 'src/runtime.cjs' },
          ]);
        },
      );
    },
  );

  it.each(['d.ts', 'd.mts', 'd.cts'])(
    'removes type dependencies from .%s declarations without trying to emit declaration files',
    async (extension) => {
      await withProject(
        {
          [`src/entry.${extension}`]: [
            "import { Shape } from './shape';",
            'export declare const value: Shape;',
          ].join('\n'),
          'src/shape.d.ts': 'export interface Shape { value: number }',
        },
        async (cwd) => {
          const entry = `src/entry.${extension}`;
          for (const enableComments of [false, true]) {
            const original = await parseDependencyTree(entry, {
              cwd,
              enableComments,
            });
            expect(original[entry]?.map(({ request }) => request)).toEqual([
              './shape',
            ]);
            const transformed = await parseDependencyTree(entry, {
              cwd,
              transform: true,
              enableComments,
            });
            expect(transformed[entry]).toEqual([]);
          }
        },
      );
    },
  );

  it('parses CommonJS files and keeps concrete glob entries distinct', async () => {
    await withProject(
      {
        'entry.cjs': "require('./dependency.cjs');",
        'dependency.cjs': 'module.exports = 1;',
        'entry.mjs': "import './runtime.mjs';",
        'entry.mts': "import './types.mts';",
        'runtime.mjs': 'export const value = 1;',
        'types.mts': 'export const value = 1;',
      },
      async (cwd) => {
        const { tree, entries } = await parseDependencyTreeWithEntries(
          ['entry.cjs', 'entry.mjs', 'entry.cjs'],
          { cwd },
        );
        expect(entries).toEqual(['entry.cjs', 'entry.mjs']);
        expect(tree['entry.cjs']).toMatchObject([
          { kind: DependencyKind.CommonJS, id: 'dependency.cjs' },
        ]);
        expect(tree['entry.mjs']).toMatchObject([{ id: 'runtime.mjs' }]);
        expect(tree['entry.mts']).toBeUndefined();
      },
    );
  });

  it.each([false, true])(
    'resolves import and require exports with tsconfig=%s',
    async (configured) => {
      const files: Record<string, string> = {
        'package.json': JSON.stringify({ type: 'module' }),
        'src/esm.mjs': [
          "import 'dual';",
          "const required = require('dual');",
          "const dynamic = import('dual');",
        ].join('\n'),
        'src/common.cjs': "require('dual'); import('dual');",
        'node_modules/dual/package.json': JSON.stringify({
          name: 'dual',
          type: 'module',
          exports: { import: './esm.js', require: './common.cjs' },
        }),
        'node_modules/dual/esm.js': 'export const value = 1;',
        'node_modules/dual/common.cjs': 'module.exports = 1;',
      };
      if (configured) {
        files['tsconfig.json'] = JSON.stringify({
          compilerOptions: { module: 'nodenext', moduleResolution: 'nodenext' },
        });
      }
      await withProject(files, async (cwd) => {
        const tree = await parseDependencyTree(
          ['src/esm.mjs', 'src/common.cjs'],
          {
            cwd,
          },
        );
        expect(tree['src/esm.mjs']?.map((dep) => dep.id)).toEqual([
          'node_modules/dual/esm.js',
          'node_modules/dual/common.cjs',
          'node_modules/dual/esm.js',
        ]);
        expect(tree['src/common.cjs']?.map((dep) => dep.id)).toEqual([
          'node_modules/dual/common.cjs',
          'node_modules/dual/esm.js',
        ]);
      });
    },
  );

  it.each([
    ['commonjs', undefined, 'common.cjs'],
    ['esnext', undefined, 'esm.js'],
    ['nodenext', 'module', 'esm.js'],
    ['nodenext', 'commonjs', 'common.cjs'],
    [undefined, undefined, 'esm.js'],
  ])(
    'uses module=%s and package type=%s for static TypeScript imports',
    async (module, type, expected) => {
      await withProject(
        {
          'package.json': JSON.stringify({ type }),
          'tsconfig.json': JSON.stringify({
            compilerOptions: {
              module,
              moduleResolution: module === 'nodenext' ? 'nodenext' : 'bundler',
              target: 'es2023',
            },
          }),
          'src/index.ts': "import 'dual';",
          'node_modules/dual/package.json': JSON.stringify({
            name: 'dual',
            exports: { import: './esm.js', require: './common.cjs' },
          }),
          'node_modules/dual/esm.js': 'export const value = 1;',
          'node_modules/dual/common.cjs': 'module.exports = 1;',
        },
        async (cwd) => {
          const tree = await parseDependencyTree('src/index.ts', { cwd });
          expect(tree['src/index.ts']).toMatchObject([
            { id: `node_modules/dual/${expected}` },
          ]);
        },
      );
    },
  );

  it('uses require for compiled CommonJS dynamic imports and import for native CommonJS', async () => {
    await withProject(
      {
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'commonjs', moduleResolution: 'nodenext' },
        }),
        'src/compiled.ts': "export const loaded = import('dual');",
        'src/native.cjs': "const loaded = import('dual');",
        'node_modules/dual/package.json': JSON.stringify({
          name: 'dual',
          exports: {
            import: {
              types: './types/import.d.mts',
              default: './runtime/import.mjs',
            },
            require: {
              types: './types/require.d.cts',
              default: './runtime/require.cjs',
            },
          },
        }),
        'node_modules/dual/types/import.d.mts':
          'export declare const value: number;',
        'node_modules/dual/types/require.d.cts':
          'export declare const value: number;',
        'node_modules/dual/runtime/import.mjs': 'export const value = 1;',
        'node_modules/dual/runtime/require.cjs': 'module.exports = 1;',
      },
      async (cwd) => {
        const tree = await parseDependencyTree(
          ['src/compiled.ts', 'src/native.cjs'],
          { cwd },
        );
        expect(tree['src/compiled.ts']).toMatchObject([
          { id: 'node_modules/dual/runtime/require.cjs' },
        ]);
        expect(tree['src/native.cjs']).toMatchObject([
          { id: 'node_modules/dual/runtime/import.mjs' },
        ]);
      },
    );
  });

  it.each([null, '../invalid.js'])(
    'respects authoritative import export target %s instead of selecting require',
    async (importTarget) => {
      await withProject(
        {
          'package.json': JSON.stringify({ type: 'module' }),
          'src/index.mjs': "import 'dual'; require('dual');",
          'node_modules/dual/package.json': JSON.stringify({
            name: 'dual',
            exports: {
              types: './types.d.ts',
              import: importTarget,
              require: './common.cjs',
            },
          }),
          'node_modules/dual/types.d.ts': 'export declare const value: number;',
          'node_modules/dual/types.js': 'module.exports = 1;',
          'node_modules/dual/common.cjs': 'module.exports = 1;',
        },
        async (cwd) => {
          const tree = await parseDependencyTree('src/index.mjs', { cwd });
          expect(tree['src/index.mjs']?.map((dep) => dep.id)).toEqual([
            null,
            'node_modules/dual/common.cjs',
          ]);
        },
      );
    },
  );

  it('respects blocked import exports without a types condition', async () => {
    await withProject(
      {
        'package.json': JSON.stringify({ type: 'module' }),
        'src/index.mjs': "import 'dual'; require('dual');",
        'node_modules/dual/package.json': JSON.stringify({
          name: 'dual',
          exports: { import: null, require: './common.cjs' },
        }),
        'node_modules/dual/common.cjs': 'module.exports = 1;',
      },
      async (cwd) => {
        const tree = await parseDependencyTree('src/index.mjs', { cwd });
        expect(tree['src/index.mjs']?.map((dep) => dep.id)).toEqual([
          null,
          'node_modules/dual/common.cjs',
        ]);
      },
    );
  });

  it.each([
    { module: 'commonjs' },
    {
      module: 'nodenext',
      moduleResolution: 'nodenext',
      resolvePackageJsonExports: false,
    },
  ])(
    'keeps legacy runtime main when exports are disabled: %j',
    async (compilerOptions) => {
      await withProject(
        {
          'tsconfig.json': JSON.stringify({ compilerOptions }),
          'src/index.ts': "import 'legacy';",
          'node_modules/legacy/package.json': JSON.stringify({
            name: 'legacy',
            types: './types/index.d.ts',
            main: './legacy.js',
            exports: { types: './types/index.d.ts', default: './modern.js' },
          }),
          'node_modules/legacy/types/index.d.ts':
            'export declare const value: number;',
          'node_modules/legacy/types/index.js': 'module.exports = 1;',
          'node_modules/legacy/legacy.js': 'module.exports = 1;',
          'node_modules/legacy/modern.js': 'module.exports = 2;',
        },
        async (cwd) => {
          const tree = await parseDependencyTree('src/index.ts', { cwd });
          expect(tree['src/index.ts']).toMatchObject([
            { id: 'node_modules/legacy/legacy.js' },
          ]);
        },
      );
    },
  );

  it('resolves types-first exports and patterns without executing runtime modules', async () => {
    await withProject(
      {
        'package.json': JSON.stringify({ type: 'module' }),
        'src/index.mjs':
          "import 'dual'; require('dual'); import 'dual/feature/extra';",
        'node_modules/dual/package.json': JSON.stringify({
          name: 'dual',
          exports: {
            '.': [
              {
                import: {
                  types: './types/import.d.mts',
                  default: './runtime/import.mjs',
                },
                require: {
                  types: './types/require.d.cts',
                  default: './runtime/require.cjs',
                },
              },
            ],
            './feature/*': {
              types: './types/*.d.mts',
              default: './runtime/*.mjs',
            },
          },
        }),
        'node_modules/dual/types/import.d.mts':
          'export declare const value: number;',
        'node_modules/dual/types/require.d.cts':
          'export declare const value: number;',
        'node_modules/dual/types/extra.d.mts':
          'export declare const value: number;',
        'node_modules/dual/runtime/import.mjs':
          "throw new Error('must not execute import');",
        'node_modules/dual/runtime/require.cjs':
          "throw new Error('must not execute require');",
        'node_modules/dual/runtime/extra.mjs':
          "throw new Error('must not execute pattern');",
      },
      async (cwd) => {
        const tree = await parseDependencyTree('src/index.mjs', { cwd });
        expect(tree['src/index.mjs']?.map((dep) => dep.id)).toEqual([
          'node_modules/dual/runtime/import.mjs',
          'node_modules/dual/runtime/require.cjs',
          'node_modules/dual/runtime/extra.mjs',
        ]);
      },
    );
  });

  it('applies configured conditions to runtime exports and package self references', async () => {
    await withProject(
      {
        'package.json': JSON.stringify({
          name: 'self',
          type: 'module',
          exports: {
            types: './types/index.d.mts',
            default: './runtime/self.mjs',
          },
          imports: {
            '#local': {
              types: './types/index.d.mts',
              default: './runtime/local.mjs',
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
        'src/index.mjs': "import 'dual'; import 'self'; import '#local';",
        'types/index.d.mts': 'export declare const value: number;',
        'runtime/self.mjs': 'export const value = 1;',
        'runtime/local.mjs': 'export const value = 1;',
        'node_modules/dual/package.json': JSON.stringify({
          name: 'dual',
          exports: {
            development: {
              types: './types/development.d.mts',
              default: './runtime/development.mjs',
            },
            default: './runtime/production.mjs',
          },
        }),
        'node_modules/dual/types/development.d.mts':
          'export declare const value: number;',
        'node_modules/dual/runtime/development.mjs': 'export const value = 1;',
        'node_modules/dual/runtime/production.mjs': 'export const value = 1;',
      },
      async (cwd) => {
        const tree = await parseDependencyTree('src/index.mjs', { cwd });
        expect(tree['src/index.mjs']?.map((dep) => dep.id)).toEqual([
          'node_modules/dual/runtime/development.mjs',
          'runtime/self.mjs',
          'runtime/local.mjs',
        ]);
      },
    );
  });

  it('matches stateful include and exclude patterns without changing caller state', async () => {
    await withProject(
      {
        'src/a.ts': "import './shared';",
        'src/b.ts': "import './shared';",
        'src/shared.ts': 'export const value = 1;',
      },
      async (cwd) => {
        const include = /src/g;
        const exclude = /missing/g;
        include.lastIndex = 2;
        exclude.lastIndex = 3;
        const tree = await parseDependencyTree(['src/a.ts', 'src/b.ts'], {
          cwd,
          include,
          exclude,
        });
        expect(Object.keys(tree).sort()).toEqual([
          'src/a.ts',
          'src/b.ts',
          'src/shared.ts',
        ]);
        expect(include.lastIndex).toBe(2);
        expect(exclude.lastIndex).toBe(3);
      },
    );
  });

  it('reuses same-mode resolutions within one analysis without caching across analyses', async () => {
    await withProject(
      {
        'package.json': JSON.stringify({ type: 'module' }),
        'src/index.mjs': "import './a.mjs'; import './b.mjs';",
        'src/a.mjs': "import './shared.mjs';",
        'src/b.mjs': "import './shared.mjs';",
        'src/shared.mjs': 'export const value = 1;',
      },
      async (cwd) => {
        let sharedResolutions = 0;
        const createResolver = API.prototype.createModuleResolver;
        const spy = vi
          .spyOn(API.prototype, 'createModuleResolver')
          .mockImplementation(async function (this: API, ...args) {
            const resolver = await createResolver.apply(this, args);
            const resolve = resolver.resolveModuleName;
            resolver.resolveModuleName = async (...request) => {
              if (request[0] === './shared.mjs') sharedResolutions++;
              return resolve.apply(resolver, request);
            };
            return resolver;
          });
        try {
          await parseDependencyTree('src/index.mjs', { cwd });
          expect(sharedResolutions).toBe(1);
          await parseDependencyTree('src/index.mjs', { cwd });
          expect(sharedResolutions).toBe(2);
        } finally {
          spy.mockRestore();
        }
      },
    );
  });

  it('should parse relative entries from a custom cwd', async () => {
    const tree = await parseDependencyTree('packages/shared/src/index.ts', {
      cwd: fixture,
    });

    expect(tree).toEqual({
      'packages/shared/src/index.ts': [
        {
          issuer: 'packages/shared/src/index.ts',
          request: './dep',
          kind: DependencyKind.StaticExport,
          id: 'packages/shared/src/dep.ts',
        },
      ],
      'packages/shared/src/dep.ts': [],
    });
  });

  it('should parse entries with Windows path separators', async () => {
    const tree = await parseDependencyTree('packages\\shared\\src\\index.ts', {
      cwd: fixture,
    });

    expect(tree).toEqual({
      'packages/shared/src/index.ts': [
        {
          issuer: 'packages/shared/src/index.ts',
          request: './dep',
          kind: DependencyKind.StaticExport,
          id: 'packages/shared/src/dep.ts',
        },
      ],
      'packages/shared/src/dep.ts': [],
    });
  });

  it('should parse an absolute entry file path', async () => {
    const tree = await parseDependencyTree(
      path.join(fixture, 'packages/shared/src/index.ts'),
      {
        context: fixture,
      },
    );

    expect(tree).toEqual({
      'packages/shared/src/index.ts': [
        {
          issuer: 'packages/shared/src/index.ts',
          request: './dep',
          kind: DependencyKind.StaticExport,
          id: 'packages/shared/src/dep.ts',
        },
      ],
      'packages/shared/src/dep.ts': [],
    });
  });

  it('should resolve aliases from an absolute tsconfig path', async () => {
    const tree = await parseDependencyTree(
      path.join(fixture, 'packages/alias-user/src/index.ts'),
      {
        context: fixture,
        tsconfig: path.join(fixture, 'tsconfig.json'),
      },
    );

    expect(tree['packages/alias-user/src/index.ts']).toEqual([
      {
        issuer: 'packages/alias-user/src/index.ts',
        request: '~/dep',
        kind: DependencyKind.StaticImport,
        id: 'packages/shared/src/dep.ts',
      },
    ]);
  });

  it('should resolve Bundler paths relative to the tsconfig', async () => {
    await withProject(
      {
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            module: 'esnext',
            moduleResolution: 'bundler',
            paths: { '@shared/*': ['./shared/*'] },
          },
        }),
        'src/index.ts': "export * from '@shared/dep';",
        'shared/dep.ts': 'export const dep = 1;',
      },
      async (cwd) => {
        const tree = await parseDependencyTree('src/index.ts', { cwd });
        expect(tree['src/index.ts']).toMatchObject([
          { request: '@shared/dep', id: 'shared/dep.ts' },
        ]);
      },
    );
  });

  it('should use the inherited baseUrl for bare imports and aliases', async () => {
    await withProject(
      {
        'tsconfig.json': JSON.stringify({ extends: './config/base.json' }),
        'config/base.json': JSON.stringify({
          compilerOptions: {
            module: 'nodenext',
            moduleResolution: 'nodenext',
            baseUrl: '../shared',
            paths: { '@shared/*': ['*'], dep: ['./missing'] },
          },
        }),
        'src/index.ts': ["import 'dep';", "import '@shared/dep';"].join('\n'),
        'shared/dep.ts': 'export const dep = 1;',
      },
      async (cwd) => {
        const tree = await parseDependencyTree('src/index.ts', { cwd });
        expect(tree['src/index.ts']).toMatchObject([
          { request: 'dep', id: 'shared/dep.ts' },
          { request: '@shared/dep', id: 'shared/dep.ts' },
        ]);
      },
    );
  });

  it('should resolve inherited paths without baseUrl from their defining config', async () => {
    await withProject(
      {
        'tsconfig.json': JSON.stringify({ extends: './config/base.json' }),
        'config/base.json': JSON.stringify({
          compilerOptions: {
            module: 'esnext',
            moduleResolution: 'bundler',
            paths: { '@shared/*': ['../shared/*'] },
          },
        }),
        'src/index.ts': "import '@shared/dep';",
        'shared/dep.ts': 'export const dep = 1;',
      },
      async (cwd) => {
        const tree = await parseDependencyTree('src/index.ts', { cwd });
        expect(tree['src/index.ts']).toMatchObject([
          { request: '@shared/dep', id: 'shared/dep.ts' },
        ]);
      },
    );
  });

  it.each([undefined, 'node'])(
    'should preserve Node10 subpath lookup with moduleResolution=%s',
    async (moduleResolution) => {
      await withProject(
        {
          'tsconfig.json': JSON.stringify({
            compilerOptions: { moduleResolution },
          }),
          'src/index.ts': "import 'legacy-package/private';",
          'node_modules/legacy-package/package.json': JSON.stringify({
            exports: { '.': './public.js' },
          }),
          'node_modules/legacy-package/private.ts': 'export const dep = 1;',
        },
        async (cwd) => {
          const tree = await parseDependencyTree('src/index.ts', { cwd });
          expect(tree['src/index.ts']).toMatchObject([
            {
              request: 'legacy-package/private',
              id: 'node_modules/legacy-package/private.ts',
            },
          ]);
        },
      );
    },
  );

  it('should ignore imports preceded by @dpdm-ignore comments', async () => {
    const entries = [
      'packages/comment-ignore/src/index.ts',
      'packages/comment-ignore/src/cycle-b.ts',
    ];
    const tree = await parseDependencyTree(entries, {
      cwd: fixture,
      enableComments: true,
    });

    expect(tree['packages/comment-ignore/src/index.ts']).toEqual([]);
    expect(tree['packages/comment-ignore/src/cycle-b.ts']).toEqual([
      {
        issuer: 'packages/comment-ignore/src/cycle-b.ts',
        request: './index',
        kind: DependencyKind.StaticImport,
        id: 'packages/comment-ignore/src/index.ts',
      },
    ]);
    expect(tree['packages/shared/src/dep.ts']).toBeUndefined();
    expect(tree['packages/ui/src/index.ts']).toBeUndefined();
    expect(parseCircular(tree)).toEqual([]);

    expect(
      await parseDependencyTree(entries, {
        cwd: fixture,
        transform: true,
        enableComments: true,
      }),
    ).toEqual(tree);
  });

  it.each([undefined, false, true])(
    'should process ignore comments only when enableComments=%s',
    async (enableComments) => {
      await withProject(
        {
          'src/index.ts': [
            "import type { T } from './types';",
            '// @dpdm-ignore',
            "enum N { X = require('./ignored') }",
            "export { runtime } from './runtime';",
          ].join('\n'),
          'src/types.ts': 'export type T = string;',
          'src/ignored.ts': 'export const ignored = 1;',
          'src/runtime.ts': 'export const runtime = 1;',
        },
        async (cwd) => {
          const original = await parseDependencyTree('src/index.ts', {
            cwd,
            ...(enableComments === undefined ? {} : { enableComments }),
          });
          expect(original['src/index.ts']).toMatchObject([
            { request: './types', id: 'src/types.ts' },
            ...(enableComments
              ? []
              : [{ request: './ignored', id: 'src/ignored.ts' }]),
            { request: './runtime', id: 'src/runtime.ts' },
          ]);

          const transformed = await parseDependencyTree('src/index.ts', {
            cwd,
            transform: true,
            ...(enableComments === undefined ? {} : { enableComments }),
          });
          expect(transformed['src/index.ts']).toMatchObject([
            ...(enableComments
              ? []
              : [{ request: './ignored', id: 'src/ignored.ts' }]),
            { request: './runtime', id: 'src/runtime.ts' },
          ]);
        },
      );
    },
  );

  it.each([undefined, false, true])(
    'should emit source maps only when enableComments=%s',
    async (enableComments) => {
      await withProject(
        {
          'src/index.ts': "import './runtime';",
          'src/runtime.ts': 'export const runtime = 1;',
        },
        async (cwd) => {
          const transpile = vi.spyOn(API.prototype, 'transpileModule');
          const transpileFile = vi.spyOn(
            API.prototype,
            'transpileModuleFromFile',
          );
          try {
            const tree = await parseDependencyTree('src/index.ts', {
              cwd,
              transform: true,
              ...(enableComments === undefined ? {} : { enableComments }),
            });
            expect(tree['src/index.ts']).toMatchObject([
              { request: './runtime', id: 'src/runtime.ts' },
            ]);
            const outputs = await Promise.all(
              [...transpile.mock.results, ...transpileFile.mock.results].map(
                ({ value }) => value,
              ),
            );
            expect(outputs.length).toBeGreaterThan(0);
            for (const output of outputs) {
              expect(Boolean(output.sourceMapText)).toBe(
                Boolean(enableComments),
              );
            }
          } finally {
            transpile.mockRestore();
            transpileFile.mockRestore();
          }
        },
      );
    },
  );

  it.each([false, true])(
    'should preserve runtime imports with enableComments=%s',
    async (enableComments) => {
      await withProject(
        {
          'src/index.tsx': [
            "import { Model } from './model';",
            "import { Runtime, type Options } from './mixed';",
            "import React from './react';",
            "import './setup';",
            "import { Reexport } from './reexport';",
            'export type Shape = typeof Model & Options;',
            'export { Reexport };',
            'export const rendered = <Runtime />;',
          ].join('\n'),
          'src/model.ts': 'export class Model {}',
          'src/mixed.ts':
            'export const Runtime = () => null; export type Options = {};',
          'src/react.ts': 'export default {};',
          'src/setup.ts': 'export {};',
          'src/reexport.ts': 'export const Reexport = 1;',
        },
        async (cwd) => {
          const tree = await parseDependencyTree('src/index.tsx', {
            cwd,
            transform: true,
            enableComments,
          });
          expect(tree['src/index.tsx']).toMatchObject([
            { request: './mixed', id: 'src/mixed.ts' },
            { request: './react', id: 'src/react.ts' },
            { request: './setup', id: 'src/setup.ts' },
            { request: './reexport', id: 'src/reexport.ts' },
          ]);
        },
      );
    },
  );

  it.each([false, true])(
    'should filter repeated requests with enableComments=%s',
    async (enableComments) => {
      await withProject(
        {
          'src/index.ts': [
            "import { Model } from './shared';",
            "const label = '😀'; import { first } from './shared';",
            '// @dpdm-ignore',
            "import { second } from './shared';",
            "export { type Model, first } from './shared';",
            'export type Type = Model;',
            'export const value = label + (first + second);',
          ].join('\r\n'),
          'src/shared.ts':
            'export type Model = string; export const first = 1, second = 2;',
        },
        async (cwd) => {
          const tree = await parseDependencyTree('src/index.ts', {
            cwd,
            transform: true,
            enableComments,
          });
          expect(tree['src/index.ts']).toMatchObject([
            { kind: DependencyKind.StaticImport, id: 'src/shared.ts' },
            ...(enableComments
              ? []
              : [{ kind: DependencyKind.StaticImport, id: 'src/shared.ts' }]),
            { kind: DependencyKind.StaticExport, id: 'src/shared.ts' },
          ]);
        },
      );
    },
  );

  it('should resolve dependencies from the nearest package tsconfig', async () => {
    const source = path.join(fixture, 'packages/ref-cycle/src');
    const tree = await parseDependencyTree('index.ts', {
      cwd: source,
    });

    expect(tree).toEqual({
      'index.ts': [
        {
          issuer: 'index.ts',
          request: '#ref-cycle/a.js',
          kind: DependencyKind.StaticExport,
          id: 'a.ts',
        },
      ],
      'a.ts': [
        {
          issuer: 'a.ts',
          request: './b.js',
          kind: DependencyKind.StaticImport,
          id: 'b.ts',
        },
      ],
      'b.ts': [
        {
          issuer: 'b.ts',
          request: './a.js',
          kind: DependencyKind.StaticImport,
          id: 'a.ts',
        },
      ],
    });
    expect(parseCircular(tree)).toEqual([['a.ts', 'b.ts']]);
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    'should parse source-phase and attributed imports with transform=%s, enableComments=%s',
    async (transform, enableComments) => {
      await withProject(
        {
          'src/index.ts': [
            "import source wasm from './static.wasm';",
            "import text from './text.txt' with { type: 'text' };",
            'export { wasm, text };',
            "const dynamic = import.source('./dynamic.wasm');",
            "const bytes = import.source('./bytes.wasm', { with: { type: 'bytes' } });",
            "const data = import('./data.json', { with: { type: 'json' } });",
            "const plain = import('./plain');",
            '// @dpdm-ignore',
            "const ignoredSource = import.source('./ignored.wasm');",
            '// @dpdm-ignore',
            "const ignoredData = import('./ignored.json', { with: { type: 'json' } });",
            "const ordinaryCall = loader.source('./ordinary.wasm');",
            "const metaCall = import.meta.source('./meta.wasm');",
            "const invalidRequire = require('./invalid', {});",
            'const computed = import.source(variable);',
          ].join('\n'),
          'src/static.wasm': '',
          'src/text.txt': 'text',
          'src/dynamic.wasm': '',
          'src/bytes.wasm': '',
          'src/data.json': '{}',
          'src/plain.ts': 'export const plain = 1;',
        },
        async (cwd) => {
          const tree = await parseDependencyTree('src/index.ts', {
            cwd,
            transform,
            enableComments,
          });
          expect(tree['src/index.ts']).toMatchObject([
            {
              request: './static.wasm',
              kind: DependencyKind.StaticImport,
              id: 'src/static.wasm',
            },
            {
              request: './text.txt',
              kind: DependencyKind.StaticImport,
              id: 'src/text.txt',
            },
            {
              request: './dynamic.wasm',
              kind: DependencyKind.DynamicImport,
              id: 'src/dynamic.wasm',
            },
            {
              request: './bytes.wasm',
              kind: DependencyKind.DynamicImport,
              id: 'src/bytes.wasm',
            },
            {
              request: './data.json',
              kind: DependencyKind.DynamicImport,
              id: 'src/data.json',
            },
            {
              request: './plain',
              kind: DependencyKind.DynamicImport,
              id: 'src/plain.ts',
            },
            ...(enableComments
              ? []
              : [
                  {
                    request: './ignored.wasm',
                    kind: DependencyKind.DynamicImport,
                    id: null,
                  },
                  {
                    request: './ignored.json',
                    kind: DependencyKind.DynamicImport,
                    id: null,
                  },
                ]),
          ]);

          const skipped = await parseDependencyTree('src/index.ts', {
            cwd,
            transform,
            enableComments,
            skipDynamicImports: true,
          });
          expect(skipped['src/index.ts']).toMatchObject([
            { request: './static.wasm', kind: DependencyKind.StaticImport },
            { request: './text.txt', kind: DependencyKind.StaticImport },
          ]);
        },
      );
    },
  );

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    'should scan nested import options with transform=%s, enableComments=%s',
    async (transform, enableComments) => {
      await withProject(
        {
          'src/index.ts': [
            "const data = import('./data.json', require('./options'));",
            "const source = import.source('./plugin.wasm', import('./async-options'));",
            '// @dpdm-ignore',
            "const ignored = import('./ignored.json', require('./ignored-options'));",
            '// @dpdm-ignore',
            "const outerIgnored = import('./outer.json', (() => {",
            "  return require('./inside-options');",
            '})());',
          ].join('\n'),
          'src/data.json': '{}',
          'src/plugin.wasm': '',
          'src/options.ts': 'export const options = {};',
          'src/async-options.ts': 'export const options = {};',
          'src/inside-options.ts': 'export const options = {};',
        },
        async (cwd) => {
          const tree = await parseDependencyTree('src/index.ts', {
            cwd,
            transform,
            enableComments,
          });
          expect(
            tree['src/index.ts']?.map(({ request, kind }) => [request, kind]),
          ).toEqual([
            ['./data.json', DependencyKind.DynamicImport],
            ['./options', DependencyKind.CommonJS],
            ['./plugin.wasm', DependencyKind.DynamicImport],
            ['./async-options', DependencyKind.DynamicImport],
            ...(enableComments
              ? []
              : [
                  ['./ignored.json', DependencyKind.DynamicImport],
                  ['./ignored-options', DependencyKind.CommonJS],
                  ['./outer.json', DependencyKind.DynamicImport],
                ]),
            ['./inside-options', DependencyKind.CommonJS],
          ]);

          const skipped = await parseDependencyTree('src/index.ts', {
            cwd,
            transform,
            enableComments,
            skipDynamicImports: true,
          });
          expect(
            skipped['src/index.ts']?.map(({ request, kind }) => [
              request,
              kind,
            ]),
          ).toEqual([
            ['./options', DependencyKind.CommonJS],
            ...(enableComments
              ? []
              : [['./ignored-options', DependencyKind.CommonJS]]),
            ['./inside-options', DependencyKind.CommonJS],
          ]);
        },
      );
    },
  );

  it('should resolve dependencies from referenced tsconfig projects', async () => {
    const packages = path.join(fixture, 'packages');
    const tree = await parseDependencyTree('ref-cycle/src/index.ts', {
      cwd: packages,
      tsconfig: 'tsconfig.json',
    });

    expect(groupCircularsByPackage(parseCircular(tree), packages)).toEqual([
      ['@repo/ref-cycle'],
    ]);
  });

  it('should group dependencies and circulars by package', async () => {
    const tree = await parseDependencyTree(
      ['packages/app/src/index.ts', 'packages/ui/src/index.ts'],
      { cwd: fixture },
    );
    const packageTree = groupDependencyTreeByPackage(tree, fixture);

    expect(
      groupEntriesByPackage(
        [
          'packages/app/src/index.ts',
          'packages/ui/src/index.ts',
          'packages/app/src/local.ts',
        ],
        fixture,
      ),
    ).toEqual(['@repo/app', '@repo/ui']);
    expect(packageTree).toEqual({
      '@repo/app': [
        {
          issuer: '@repo/app',
          request: '../../shared/src',
          kind: DependencyKind.StaticImport,
          id: '@repo/shared',
        },
        {
          issuer: '@repo/app',
          request: '../../ui/src',
          kind: DependencyKind.StaticImport,
          id: '@repo/ui',
        },
      ],
      '@repo/ui': [
        {
          issuer: '@repo/ui',
          request: '../../shared/src',
          kind: DependencyKind.StaticImport,
          id: '@repo/shared',
        },
      ],
      '@repo/shared': [],
    });
    expect(parseCircular(packageTree)).toEqual([]);
  });

  it('should detect package-level circular dependencies', async () => {
    const tree = await parseDependencyTree(
      ['packages/cycle-a/src/index.ts', 'packages/cycle-b/src/index.ts'],
      {
        cwd: fixture,
      },
    );
    const packageTree = groupDependencyTreeByPackage(tree, fixture);

    const circulars = parseCircular(packageTree);
    expect(circulars).toHaveLength(1);
    expect(circulars[0].sort()).toEqual(['@repo/cycle-a', '@repo/cycle-b']);
  });
});
