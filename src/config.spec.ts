/*!
 * Copyright 2019 acrazing <joking.young@gmail.com>. All rights reserved.
 * @since 2026-07-28 23:00:00
 */

import fs from 'node:fs/promises';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'node:url';
import { findConfigFile, loadConfig } from './config.js';

describe('config', () => {
  const fixture = path.join(import.meta.dirname, '../fixtures/config');

  it('should find and load TypeScript config files', async () => {
    expect(findConfigFile(fixture)).toBe(path.join(fixture, 'dpdm.config.ts'));
    await expect(loadConfig(fixture)).resolves.toEqual({
      files: ['src/index.ts'],
      tree: false,
      circular: true,
      warning: false,
      ignoreMissWarning: ['^vscode$'],
    });
  });

  it.each(['ts', 'mts', 'cts'])(
    'loads a .%s config with an import relative to the config file',
    async (extension) => {
      const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'dpdm-config-'));
      const filename = path.join(cwd, `dpdm.config.${extension}`);
      try {
        await fs.writeFile(
          filename,
          [
            "import file from './entry.cjs';",
            'const files: string[] = [file];',
            `export default { files, tree: ${extension === 'mts' ? 'import.meta.url' : '__filename'}.endsWith('.${extension}') };`,
          ].join('\n'),
        );
        await fs.writeFile(
          path.join(cwd, 'entry.cjs'),
          "module.exports = 'entry.ts';",
        );

        await expect(loadConfig(cwd)).resolves.toEqual({
          files: ['entry.ts'],
          tree: true,
        });
      } finally {
        await fs.rm(cwd, { recursive: true, force: true });
      }
    },
  );

  it.each(['mts', 'ts'])(
    'loads ESM .%s configs with native imports, import.meta and top-level await',
    async (extension) => {
      const cwd = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'dpdm-config-')),
      );
      const dir = path.join(cwd, 'config');
      const filename = path.join(dir, `dpdm.config.${extension}`);
      try {
        await fs.mkdir(dir);
        await fs.mkdir(path.join(cwd, 'node_modules/config-entry'), {
          recursive: true,
        });
        await fs.writeFile(
          path.join(cwd, 'package.json'),
          JSON.stringify({ type: 'module' }),
        );
        await fs.writeFile(
          path.join(cwd, 'node_modules/config-entry/package.json'),
          JSON.stringify({
            type: 'module',
            exports: { import: './entry.js' },
          }),
        );
        await fs.writeFile(
          path.join(cwd, 'node_modules/config-entry/entry.js'),
          "export default 'package.ts';",
        );
        await fs.writeFile(
          path.join(dir, 'entry.mjs'),
          "export default 'entry.ts';",
        );
        await fs.writeFile(
          filename,
          [
            "import entry from './entry.mjs';",
            "import packageEntry from 'config-entry';",
            'const files: string[] = await Promise.resolve([entry, packageEntry]);',
            'export default {',
            '  files,',
            '  cwd: import.meta.dirname,',
            '  context: import.meta.url,',
            "  tree: import.meta.resolve('./entry.mjs') === new URL('./entry.mjs', import.meta.url).href,",
            '};',
          ].join('\n'),
        );

        await expect(
          loadConfig(cwd, path.relative(cwd, filename)),
        ).resolves.toEqual({
          files: ['entry.ts', 'package.ts'],
          cwd: dir,
          context: pathToFileURL(filename).href,
          tree: true,
        });
      } finally {
        await fs.rm(cwd, { recursive: true, force: true });
      }
    },
  );

  it('keeps .cts configs in CommonJS even inside a module package', async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'dpdm-config-'));
    const filename = path.join(cwd, 'dpdm.config.cts');
    try {
      await fs.writeFile(path.join(cwd, 'package.json'), '{"type":"module"}');
      await fs.writeFile(
        filename,
        'export = { files: [__filename], cwd: __dirname };',
      );

      await expect(loadConfig(cwd)).resolves.toEqual({
        files: [filename],
        cwd,
      });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it('loads different ESM configs concurrently without mixing their sources', async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'dpdm-config-'));
    try {
      for (const name of ['a', 'b']) {
        await fs.writeFile(
          path.join(cwd, `${name}.mts`),
          `const files: string[] = await Promise.resolve(['${name}.ts']); export default { files };`,
        );
      }

      await expect(
        Promise.all(['a', 'b'].map((name) => loadConfig(cwd, `${name}.mts`))),
      ).resolves.toEqual([{ files: ['a.ts'] }, { files: ['b.ts'] }]);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it('loads JSON config files containing a UTF-8 BOM', async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'dpdm-config-'));
    try {
      await fs.writeFile(
        path.join(cwd, 'dpdm.config.json'),
        '\uFEFF' + JSON.stringify({ files: ['src/index.ts'], tree: false }),
      );

      await expect(loadConfig(cwd)).resolves.toEqual({
        files: ['src/index.ts'],
        tree: false,
      });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it('rejects malformed JSON config files', async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'dpdm-config-'));
    const filename = path.join(cwd, 'dpdm.config.json');
    try {
      await fs.writeFile(filename, '{');

      const config = loadConfig(cwd);
      await expect(config).rejects.toBeInstanceOf(SyntaxError);
      await expect(config).rejects.toThrow(filename);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});
