import { execFile } from 'node:child_process';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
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
  it('reports its own version independently of its caller and hoisted dependencies', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'dpdm-version-'));
    const packageDir = path.join(cwd, 'package');
    try {
      await cp(
        path.join(import.meta.dirname, '..'),
        path.join(packageDir, 'src'),
        {
          recursive: true,
          filter: (filename) => !filename.endsWith('.spec.ts'),
        },
      );
      await writeFile(
        path.join(cwd, 'package.json'),
        JSON.stringify({ name: 'consumer', version: '1.2.3', private: true }),
      );
      await writeFile(
        path.join(packageDir, 'package.json'),
        JSON.stringify({
          name: 'dpdm-version-fixture',
          version: '9.8.7',
          type: 'module',
        }),
      );
      await symlink(
        path.join(import.meta.dirname, '../../node_modules'),
        path.join(packageDir, 'node_modules'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const { stdout, stderr } = await execute(
        process.execPath,
        [
          '--import',
          import.meta.resolve('tsx'),
          path.join(packageDir, 'src/bin/dpdm.ts'),
          '--version',
        ],
        { cwd },
      );
      expect(stdout.trim()).toBe('9.8.7');
      expect(stderr).toBe('');
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it.each([
    { transform: false, config: undefined, flags: [], enabled: false },
    { transform: true, config: undefined, flags: [], enabled: false },
    {
      transform: false,
      config: undefined,
      flags: ['--enable-comments'],
      enabled: true,
    },
    { transform: true, config: true, flags: [], enabled: true },
    {
      transform: true,
      config: true,
      flags: ['--no-enable-comments'],
      enabled: false,
    },
    {
      transform: true,
      config: false,
      flags: ['--enable-comments'],
      enabled: true,
    },
  ])(
    'handles comments with transform=$transform, config=$config, flags=$flags',
    async ({ transform, config, flags, enabled }) => {
      const cwd = await mkdtemp(path.join(tmpdir(), 'dpdm-comments-'));
      const output = path.join(cwd, 'result.json');
      try {
        await writeFile(
          path.join(cwd, 'entry.ts'),
          "// @dpdm-ignore\nimport './ignored';",
        );
        await writeFile(
          path.join(cwd, 'ignored.ts'),
          'export const value = 1;',
        );
        await writeFile(
          path.join(cwd, 'dpdm.config.json'),
          JSON.stringify({ transform, enableComments: config }),
        );
        const { stdout, stderr } = await execute(process.execPath, [
          '--import',
          'tsx',
          cli,
          '--cwd',
          cwd,
          '--output',
          output,
          '--no-progress',
          '--no-tree',
          '--no-warning',
          '--no-circular',
          ...flags,
          'entry.ts',
        ]);

        const { tree } = JSON.parse(await readFile(output, 'utf8'));
        expect(tree['entry.ts']).toEqual(
          enabled
            ? []
            : [
                {
                  issuer: 'entry.ts',
                  request: './ignored',
                  kind: 'StaticImport',
                  id: 'ignored.ts',
                },
              ],
        );
        expect(stdout).toBe('');
        expect(stderr).toBe('');
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );

  it('filters dynamic file edges before checking package cycles', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'dpdm-package-cycles-'));
    const files = {
      'packages/a/package.json': JSON.stringify({ name: 'package-a' }),
      'packages/b/package.json': JSON.stringify({ name: 'package-b' }),
      'packages/a/src/one.ts': "import('../../b/src/one.ts');",
      'packages/a/src/two.ts': "import '../../b/src/two.ts';",
      'packages/a/src/three.ts': 'export const three = 3;',
      'packages/b/src/one.ts': 'export const one = 1;',
      'packages/b/src/two.ts': 'export const two = 2;',
      'packages/b/src/three.ts': "import '../../a/src/three.ts';",
    };
    try {
      for (const [name, source] of Object.entries(files)) {
        const filename = path.join(cwd, name);
        await mkdir(path.dirname(filename), { recursive: true });
        await writeFile(filename, source);
      }
      const args = [
        '--import',
        'tsx',
        cli,
        '--cwd',
        cwd,
        '--no-progress',
        '--no-tree',
        '--no-warning',
        '--group-by-package',
        '--skip-dynamic-imports',
        'circular',
        '--exit-code',
        'circular:7',
        'packages/a/src/one.ts',
        'packages/a/src/two.ts',
        'packages/b/src/three.ts',
      ];
      await expect(execute(process.execPath, args)).rejects.toMatchObject({
        code: 7,
      });

      await writeFile(
        path.join(cwd, 'packages/a/src/two.ts'),
        'export const two = 2;',
      );
      const { stdout } = await execute(process.execPath, args);
      expect(stdout).toContain('no circular dependency was found');
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it.each(['256', '-1', '1.5', 'Infinity'])(
    'rejects invalid circular exit code %s before analyzing',
    async (code) => {
      await expect(
        execute(process.execPath, [
          '--import',
          'tsx',
          cli,
          '--cwd',
          fixture,
          '--exit-code',
          `circular:${code}`,
          'packages/cycle-a/src/index.ts',
        ]),
      ).rejects.toMatchObject({
        code: 1,
        stdout: '',
        stderr: expect.stringContaining(
          'exit code should be an integer between 0 and 128',
        ),
      });
    },
  );

  it('suppresses progress output when --no-progress is set', async () => {
    const { stdout, stderr } = await execute(process.execPath, [
      '--import',
      'tsx',
      cli,
      '--cwd',
      fixture,
      '--no-progress',
      '--no-tree',
      '--no-warning',
      '--no-circular',
      'packages/shared/src/index.ts',
    ]);
    expect(stdout).toBe('');
    expect(stderr).toBe('');
  });

  it.each([false, true])(
    'honors ignored file edges when group-by-package=%s',
    async (grouped) => {
      const { stdout } = await execute(process.execPath, [
        '--import',
        'tsx',
        cli,
        '--cwd',
        fixture,
        '--no-progress',
        '--no-tree',
        '--no-warning',
        '--exit-code',
        'circular:7',
        '--skip-imports',
        'packages/cycle-a/src/index.ts:packages/cycle-b/src/index.ts',
        ...(grouped ? ['--group-by-package'] : []),
        '--',
        'packages/cycle-a/src/index.ts',
      ]);
      expect(stdout).toContain('no circular dependency was found');
    },
  );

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
