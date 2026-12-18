/*!
 * Copyright 2019 acrazing <joking.young@gmail.com>. All rights reserved.
 * @since 2019-07-17 18:45:32
 */

import { statSync, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import chalk from 'chalk';
import * as G from 'glob';
import { createRequire, isBuiltin } from 'node:module';
import path from 'path';
import { DependencyKind } from './consts.js';
import { readJson, readJsonSync } from './json.js';
import { resolveRuntimeModule } from './runtime-resolver.js';
import {
  Dependency,
  DependencyTree,
  ParseOptions,
  WarningOptions,
} from './types.js';

export type SkippedImport = readonly [string, string];

export function testRegExp(regexp: RegExp, value: string): boolean {
  if (!regexp.global && !regexp.sticky) {
    return regexp.test(value);
  }
  const lastIndex = regexp.lastIndex;
  try {
    regexp.lastIndex = 0;
    return regexp.test(value);
  } finally {
    regexp.lastIndex = lastIndex;
  }
}

function createSkippedImportsRegExp(
  skipImports: readonly SkippedImport[],
): RegExp {
  if (skipImports.length === 0) {
    return /$./;
  }
  return new RegExp(
    `^(?:${skipImports.map((item) => item.join(':')).join('|')})$`,
  );
}

export const defaultOptions: ParseOptions = {
  cwd: process.cwd(),
  context: process.cwd(),
  extensions: [
    '',
    '.ts',
    '.tsx',
    '.mts',
    '.cts',
    '.mjs',
    '.cjs',
    '.js',
    '.jsx',
    '.json',
  ],
  js: ['.ts', '.tsx', '.mts', '.cts', '.mjs', '.cjs', '.js', '.jsx'],
  include: /.*/,
  exclude: /node_modules/,
  tsconfig: void 0,
  transform: false,
  enableComments: false,
  skipDynamicImports: false,
  onProgress: () => void 0,
};

export const defaultWarningOptions: WarningOptions = {
  ignoreMissWarnings: [],
  ignoreSkipWarnings: [],
};

export function normalizeOptions(options: Partial<ParseOptions>): ParseOptions {
  const newOptions = { ...defaultOptions, ...options };
  newOptions.extensions = [...newOptions.extensions];
  newOptions.js = [...newOptions.js];
  newOptions.cwd = path.resolve(options.cwd || process.cwd());
  newOptions.context = path.resolve(newOptions.cwd, options.context || '.');
  if (newOptions.extensions.indexOf('') < 0) {
    newOptions.extensions.unshift('');
  }
  if (options.tsconfig === void 0) {
    try {
      const tsconfig = path.join(newOptions.context, 'tsconfig.json');
      const stat = statSync(tsconfig);
      if (stat.isFile()) {
        newOptions.tsconfig = tsconfig;
      }
    } catch {}
  } else {
    const tsconfig = path.resolve(newOptions.cwd, options.tsconfig);
    let stat: Stats | undefined;
    try {
      stat = statSync(tsconfig);
    } catch {}
    if (!stat || !stat.isFile()) {
      throw new Error(`specified tsconfig "${options.tsconfig}" is not a file`);
    }
    newOptions.tsconfig = tsconfig;
  }
  return newOptions;
}

export function globFiles(pattern: string, cwd: string): Promise<string[]> {
  return G.glob(pattern, {
    cwd,
    windowsPathsNoEscape: pattern.includes('\\'),
  });
}

export async function appendSuffix(
  request: string,
  extensions: string[],
): Promise<string | null> {
  for (const ext of extensions) {
    try {
      const stat = await fs.stat(request + ext);
      if (stat.isFile()) {
        return request + ext;
      }
    } catch {}
  }
  try {
    const stat = await fs.stat(request);
    if (stat.isDirectory()) {
      return appendSuffix(path.join(request, 'index'), extensions);
    }
  } catch {}
  return null;
}

export type Resolver = (
  context: string,
  request: string,
  extensions: string[],
  mode?: 'import' | 'require',
) => Promise<string | null>;

export const simpleResolver: Resolver = async (
  context: string,
  request: string,
  extensions: string[],
  mode = 'require',
) => {
  if (path.isAbsolute(request)) {
    return appendSuffix(request, extensions);
  }
  if (request.charAt(0) === '.') {
    return appendSuffix(path.join(context, request), extensions);
  }
  if (request.startsWith('#')) {
    const target = await resolveRuntimeModule(request, context, mode);
    return typeof target === 'string'
      ? isBuiltin(target)
        ? target
        : appendSuffix(target, extensions)
      : null;
  }
  // is package
  const nodePath = { paths: [context] };
  const { resolve } = createRequire(path.resolve(context, 'index.js'));
  try {
    const pkgPath = resolve(path.join(request, 'package.json'), nodePath);
    const pkgJson = await readJson(pkgPath);
    const id = path.join(path.dirname(pkgPath), pkgJson.module || pkgJson.main);
    return appendSuffix(id, extensions);
  } catch {}
  try {
    return resolve(request, nodePath);
  } catch {}
  return null;
};

export function relativePath(context: string, filename: string): string {
  return path.relative(context, filename).split(path.sep).join('/');
}

export function shortenTree(
  context: string,
  tree: DependencyTree,
): DependencyTree {
  const output: DependencyTree = {};
  for (const key in tree) {
    const shortKey = isBuiltin(key) ? key : relativePath(context, key);
    output[shortKey] = tree[key]
      ? tree[key]!.map(
          (item) =>
            ({
              ...item,
              issuer: shortKey,
              id:
                item.id === null || isBuiltin(item.id)
                  ? item.id
                  : relativePath(context, item.id),
            }) as Dependency,
        )
      : null;
  }
  return output;
}

function getPackageNameFromRequest(request: string): string | null {
  if (request.startsWith('.') || path.isAbsolute(request)) {
    return null;
  }
  const parts = request.split('/');
  if (request.startsWith('@')) {
    return parts.length > 1 ? parts.slice(0, 2).join('/') : request;
  }
  return parts[0] || null;
}

function getPackageNameFromPath(
  context: string,
  id: string,
  cache: Map<string, string | null>,
): string | null {
  if (isBuiltin(id)) {
    return id;
  }
  const fullPath = path.isAbsolute(id) ? id : path.resolve(context, id);
  let current = path.extname(fullPath) ? path.dirname(fullPath) : fullPath;
  const root = path.parse(current).root;
  const visited: string[] = [];

  function remember(name: string | null): string | null {
    for (const dir of visited) {
      cache.set(dir, name);
    }
    return name;
  }

  while (true) {
    const cached = cache.get(current);
    if (cached !== void 0) {
      return remember(cached);
    }
    visited.push(current);

    try {
      const pkg = readJsonSync(path.join(current, 'package.json'));
      const name =
        typeof pkg.name === 'string' && pkg.name
          ? pkg.name
          : relativePath(context, current) || path.basename(current);
      return remember(name);
    } catch {}

    if (current === root) {
      return remember(null);
    }
    current = path.dirname(current);
  }
}

export function getPackageName(context: string, id: string): string | null {
  return createPackageNameResolver(context)(id);
}

export type PackageNameResolver = (id: string) => string | null;

export function createPackageNameResolver(
  context: string,
): PackageNameResolver {
  const cache = new Map<string, string | null>();
  return (id) => getPackageNameFromPath(context, id, cache);
}

export function groupDependencyTreeByPackage(
  tree: DependencyTree,
  context: string,
  resolvePackage = createPackageNameResolver(context),
): DependencyTree {
  const packages: Record<string, Dependency[] | null> = {};
  const edges: Record<string, Map<string, Dependency>> = {};

  function ensurePackage(id: string, ignored = false) {
    if (!(id in packages)) {
      packages[id] = ignored ? null : [];
    } else if (packages[id] === null && !ignored) {
      packages[id] = [];
    }
  }

  for (const id in tree) {
    const issuerPackage = resolvePackage(id) || id;
    const deps = tree[id];
    ensurePackage(issuerPackage, deps === null);
    if (!deps) {
      continue;
    }

    for (const dep of deps) {
      const dependencyPackage = dep.id
        ? resolvePackage(dep.id)
        : getPackageNameFromRequest(dep.request);
      if (!dependencyPackage || dependencyPackage === issuerPackage) {
        continue;
      }

      ensurePackage(dependencyPackage, dep.id ? tree[dep.id] === null : false);
      const edgeSet = (edges[issuerPackage] =
        edges[issuerPackage] || new Map());
      const existing = edgeSet.get(dependencyPackage);
      if (existing) {
        if (
          existing.kind === DependencyKind.DynamicImport &&
          dep.kind !== DependencyKind.DynamicImport
        ) {
          existing.kind = dep.kind;
          existing.request = dep.request;
        }
        continue;
      }
      const edge = {
        issuer: issuerPackage,
        request: dep.request,
        kind: dep.kind,
        id: dependencyPackage,
      };
      edgeSet.set(dependencyPackage, edge);
      (packages[issuerPackage] as Dependency[]).push(edge);
    }
  }

  for (const id in packages) {
    packages[id]?.sort((a, b) => a.id!.localeCompare(b.id!));
  }
  return packages;
}

export function groupEntriesByPackage(
  entries: string[],
  context: string,
  resolvePackage = createPackageNameResolver(context),
): string[] {
  const output: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const id = resolvePackage(entry) || entry;
    if (!seen.has(id)) {
      output.push(id);
      seen.add(id);
    }
  }
  return output;
}

function getCircularKey(circular: string[]): string {
  if (circular.length < 2) {
    return circular.join('\0');
  }
  const rotations = circular.map((_, index) =>
    circular.slice(index).concat(circular.slice(0, index)).join('\0'),
  );
  return rotations.sort()[0];
}

export function uniqueCirculars(circulars: string[][]): string[][] {
  const output: string[][] = [];
  const seen = new Set<string>();
  for (const circular of circulars) {
    const key = getCircularKey(circular);
    if (!seen.has(key)) {
      seen.add(key);
      output.push(circular);
    }
  }
  return output;
}

export function groupCircularsByPackage(
  circulars: string[][],
  context: string,
  resolvePackage = createPackageNameResolver(context),
): string[][] {
  return uniqueCirculars(
    circulars.map((circular) => {
      const packages: string[] = [];
      for (const id of circular) {
        const packageName = resolvePackage(id) || id;
        if (packages[packages.length - 1] !== packageName) {
          packages.push(packageName);
        }
      }
      return packages;
    }),
  );
}

export function filterCircularDependencies(
  tree: DependencyTree,
  skipDynamicImports: boolean,
  skipImports: readonly SkippedImport[],
): DependencyTree {
  const skippedImports = createSkippedImportsRegExp(skipImports);
  return Object.fromEntries(
    Object.entries(tree).map(([id, dependencies]) => [
      id,
      dependencies?.filter(
        (dep) =>
          (!skipDynamicImports || dep.kind !== DependencyKind.DynamicImport) &&
          !skippedImports.test(`${dep.issuer}:${dep.id}`),
      ) ?? null,
    ]),
  );
}

export function parseCircular(
  tree: DependencyTree,
  skipDynamicImports: boolean = false,
  skipImports: readonly SkippedImport[] = [],
): string[][] {
  const circulars: string[][] = [];
  const skippedImports = createSkippedImportsRegExp(skipImports);

  tree = { ...tree };

  function visit(id: string, used: string[]) {
    const index = used.indexOf(id);
    if (index > -1) {
      circulars.push(used.slice(index));
    } else if (tree[id]) {
      used.push(id);
      const deps = tree[id];
      delete tree[id];
      deps &&
        deps.forEach((dep) => {
          if (
            dep.id &&
            (!skipDynamicImports ||
              dep.kind !== DependencyKind.DynamicImport) &&
            !skippedImports.test(`${dep.issuer}:${dep.id}`)
          ) {
            visit(dep.id, used.slice());
          }
        });
    }
  }

  for (const id in tree) {
    visit(id, []);
  }
  return circulars;
}

export function parseDependents(
  tree: DependencyTree,
): Record<string, string[]> {
  const output: Record<string, string[]> = {};
  for (const key in tree) {
    const deps = tree[key];
    if (deps) {
      deps.forEach((dep) => {
        if (dep.id) {
          (output[dep.id] = output[dep.id] || []).push(key);
        }
      });
    }
  }
  for (const key in output) {
    output[key].sort();
  }
  return output;
}

export function parseWarnings(
  tree: DependencyTree,
  dependents = parseDependents(tree),
  options: Partial<WarningOptions> = {},
): string[] {
  const fullOptions = { ...defaultWarningOptions, ...options };
  const warnings: string[] = [];
  const builtin = new Set<string>();
  for (const key in tree) {
    const deps = tree[key];
    if (!builtin.has(key) && isBuiltin(key)) {
      builtin.add(key);
    }
    if (!deps) {
      if (
        fullOptions.ignoreSkipWarnings.some((regexp) => testRegExp(regexp, key))
      ) {
        continue;
      }
      const parents = dependents[key] || [];
      const total = parents.length;
      warnings.push(
        `skip ${JSON.stringify(key)}, issuers: ${parents
          .slice(0, 2)
          .map((id) => JSON.stringify(id))
          .join(', ')}${total > 2 ? ` (${total - 2} more...)` : ''}`,
      );
    } else {
      for (const dep of deps) {
        if (
          !dep.id &&
          !fullOptions.ignoreMissWarnings.some((regexp) =>
            testRegExp(regexp, dep.request),
          )
        ) {
          warnings.push(
            `miss ${JSON.stringify(dep.request)} in ${JSON.stringify(
              dep.issuer,
            )}`,
          );
        }
      }
    }
  }
  if (builtin.size > 0) {
    warnings.push(
      'node ' + Array.from(builtin, (item) => JSON.stringify(item)).join(', '),
    );
  }
  return warnings.sort();
}

export function prettyTree(
  tree: DependencyTree,
  entries: string[],
  prefix = '  ',
) {
  const lines: string[] = [];
  let id = 0;
  const idMap: Record<string, number> = {};
  const digits = Math.ceil(Math.log10(Object.keys(tree).length));

  function visit(item: string, prefix: string, hasMore: boolean) {
    const isNew = idMap[item] === void 0;
    const iid = (idMap[item] ??= id++);
    let line = chalk.gray(
      prefix + '- ' + iid.toString().padStart(digits, '0') + ') ',
    );
    const deps = tree[item];
    if (isBuiltin(item)) {
      lines.push(line + chalk.blue(item));
      return;
    } else if (!isNew) {
      lines.push(line + chalk.gray(item));
      return;
    } else if (!deps) {
      lines.push(line + chalk.yellow(item));
      return;
    }
    lines.push(line + item);
    prefix += hasMore ? '·   ' : '    ';
    for (let i = 0; i < deps.length; i++) {
      visit(deps[i].id || deps[i].request, prefix, i < deps.length - 1);
    }
  }

  for (let i = 0; i < entries.length; i++) {
    visit(entries[i], prefix, i < entries.length - 1);
  }

  return lines.join('\n');
}

export function prettyCircular(circulars: string[][], prefix = '  ') {
  const digits = Math.ceil(Math.log10(circulars.length));
  return circulars
    .map((line, index) => {
      return (
        chalk.gray(
          `${prefix}${(index + 1).toString().padStart(digits, '0')}) `,
        ) + line.map((item) => chalk.red(item)).join(chalk.gray(' -> '))
      );
    })
    .join('\n');
}

export function prettyWarning(warnings: string[], prefix = '  ') {
  const digits = Math.ceil(Math.log10(warnings.length));
  return warnings
    .map((line, index) => {
      return (
        chalk.gray(
          `${prefix}${(index + 1).toString().padStart(digits, '0')}) `,
        ) + chalk.yellow(line)
      );
    })
    .join('\n');
}

export function isEmpty(v: unknown) {
  if (v == null) {
    return true;
  }
  for (const k in v) {
    if (v.hasOwnProperty(k)) {
      return false;
    }
  }
  return true;
}
