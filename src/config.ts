/*!
 * Copyright 2019 acrazing <joking.young@gmail.com>. All rights reserved.
 * @since 2026-07-28 23:00:00
 */

import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire, register } from 'node:module';
import * as nodeModule from 'node:module';
import { MessageChannel } from 'node:worker_threads';
import path from 'path';
import { ScriptTarget } from 'typescript/ast';
import { API, ModuleKind } from 'typescript/async';
import { pathToFileURL } from 'url';
import { readJson } from './json.js';
import type { Config } from './types.js';

const configNames = [
  'dpdm.config.ts',
  'dpdm.config.mts',
  'dpdm.config.cts',
  'dpdm.config.mjs',
  'dpdm.config.cjs',
  'dpdm.config.js',
  'dpdm.config.json',
];

// Serve compiled configs at their original URLs so Node retains native ESM
// resolution, import.meta and top-level await without writing temporary files.
const esmConfigHook = `
const sources = new Map();

export function initialize({ port }) {
  port.on('message', ({ id, url, source }) => {
    if (source === undefined) sources.delete(url);
    else sources.set(url, source);
    port.postMessage(id);
  });
  port.unref();
}

export async function load(url, context, nextLoad) {
  const source = sources.get(url);
  if (source !== undefined) {
    return { format: 'module', source, shortCircuit: true };
  }
  return nextLoad(url, context);
}
`;

let esmConfigLoader:
  { setSource: (url: string, source?: string) => Promise<void> } | undefined;

function getEsmConfigLoader() {
  if (esmConfigLoader) {
    return esmConfigLoader;
  }
  if (typeof nodeModule.registerHooks === 'function') {
    const sources = new Map<string, string>();
    nodeModule.registerHooks({
      load(url, context, nextLoad) {
        const source = sources.get(url);
        return source === undefined
          ? nextLoad(url, context)
          : { format: 'module', source, shortCircuit: true };
      },
    });
    esmConfigLoader = {
      async setSource(url, source) {
        if (source === undefined) sources.delete(url);
        else sources.set(url, source);
      },
    };
    return esmConfigLoader;
  }
  const { port1, port2 } = new MessageChannel();
  const pending = new Map<number, () => void>();
  let nextId = 0;
  port1.on('message', (id: number) => {
    pending.get(id)?.();
    pending.delete(id);
    if (pending.size === 0) {
      port1.unref();
    }
  });
  port1.unref();
  try {
    register(`data:text/javascript,${encodeURIComponent(esmConfigHook)}`, {
      data: { port: port2 },
      transferList: [port2],
    });
  } catch (error) {
    port1.close();
    port2.close();
    throw error;
  }
  esmConfigLoader = {
    setSource(url, source) {
      return new Promise<void>((resolve) => {
        const id = ++nextId;
        pending.set(id, resolve);
        port1.ref();
        port1.postMessage({ id, url, source });
      });
    },
  };
  return esmConfigLoader;
}

async function isEsmConfig(filename: string): Promise<boolean> {
  if (filename.endsWith('.mts')) {
    return true;
  }
  if (filename.endsWith('.cts')) {
    return false;
  }
  let dir = path.dirname(filename);
  while (true) {
    const pkg = path.join(dir, 'package.json');
    if (existsSync(pkg)) {
      return (await readJson(pkg)).type === 'module';
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return false;
    }
    dir = parent;
  }
}

function unwrapConfig(value: unknown): Config {
  const config =
    value &&
    typeof value === 'object' &&
    'default' in value &&
    (value as { default?: unknown }).default
      ? (value as { default: unknown }).default
      : value;

  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('dpdm config should export an object');
  }
  return config as Config;
}

async function loadTsConfigFile(filename: string): Promise<Config> {
  const canonicalFilename = await realpath(filename);
  const esm = await isEsmConfig(canonicalFilename);
  const source = await readFile(filename, 'utf8');
  const api = new API();
  let output: string;
  try {
    const { outputText } = await api.transpileModule(source, {
      compilerOptions: {
        module: esm ? ModuleKind.ESNext : ModuleKind.CommonJS,
        target: ScriptTarget.ES2023,
      },
      fileName: filename,
    });
    output = outputText;
  } finally {
    await api.close();
  }
  if (esm) {
    const url = pathToFileURL(canonicalFilename).href;
    const loader = getEsmConfigLoader();
    await loader.setSource(url, output);
    try {
      return unwrapConfig(await import(url));
    } finally {
      await loader.setSource(url);
    }
  }
  const require = createRequire(filename);
  const dirname = path.dirname(filename);
  const configModule = { exports: {} as unknown };
  const execute = new Function(
    'exports',
    'require',
    'module',
    '__filename',
    '__dirname',
    output,
  ) as (
    exports: unknown,
    require: NodeRequire,
    module: { exports: unknown },
    filename: string,
    dirname: string,
  ) => void;

  execute(configModule.exports, require, configModule, filename, dirname);
  return unwrapConfig(configModule.exports);
}

async function loadJsConfigFile(filename: string): Promise<Config> {
  const config = await import(pathToFileURL(filename).href);
  return unwrapConfig(config);
}

export function defineConfig(config: Config): Config {
  return config;
}

export function findConfigFile(cwd: string): string | undefined {
  for (const name of configNames) {
    const filename = path.join(cwd, name);
    if (existsSync(filename)) {
      return filename;
    }
  }
  return undefined;
}

export async function loadConfig(
  cwd: string,
  configPath?: string,
): Promise<Config> {
  const filename = configPath
    ? path.resolve(cwd, configPath)
    : findConfigFile(cwd);
  if (!filename) {
    return {};
  }

  const ext = path.extname(filename);
  if (ext === '.json') {
    return unwrapConfig(await readJson(filename));
  }
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') {
    return loadTsConfigFile(filename);
  }
  return loadJsConfigFile(filename);
}
