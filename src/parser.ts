/*!
 * Copyright 2019 acrazing <joking.young@gmail.com>. All rights reserved.
 * @since 2019-07-17 18:45:32
 */

import { isBuiltin } from 'node:module';
import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'path';
import {
  type Node,
  ScriptTarget,
  type SourceFile,
  type StringLiteral,
  SyntaxKind,
} from 'typescript/ast';
import {
  isCallExpression,
  isExportDeclaration,
  isIdentifier,
  isImportDeclaration,
  isMetaProperty,
  isStatement,
  isStringLiteral,
} from 'typescript/ast/is';
import { getLeadingCommentRanges } from 'typescript/ast/scanner';
import {
  API,
  JsxEmit,
  ModuleKind,
  ModuleResolutionKind,
  type RawCompilerOptions,
} from 'typescript/async';
import { DependencyKind } from './consts.js';
import { readJsonSync } from './json.js';
import { resolveRuntimeModule } from './runtime-resolver.js';
import { Dependency, DependencyTree, ParseOptions } from './types.js';
import {
  globFiles,
  normalizeOptions,
  relativePath,
  Resolver,
  shortenTree,
  simpleResolver,
  testRegExp,
} from './utils.js';

type ModuleResolver = Awaited<ReturnType<API['createModuleResolver']>>;

interface TsConfigProject {
  dir: string;
  options: RawCompilerOptions;
  resolver: ModuleResolver;
}

type ResolutionMode = 'import' | 'require';

interface DependencyResolver {
  resolve: Resolver;
  getFileMode: (filename: string) => Promise<ResolutionMode>;
  getDynamicMode: (filename: string) => Promise<ResolutionMode>;
}

function getResolverOptions(options: RawCompilerOptions): RawCompilerOptions {
  const { baseUrl, ...resolverOptions } = options;
  if (baseUrl !== undefined) {
    // Preserve baseUrl by trying it after the targets of any matching alias.
    const paths = Object.fromEntries(
      Object.entries(options.paths ?? {}).map(([pattern, targets]) => [
        pattern,
        [...targets, pattern].map((target) => path.resolve(baseUrl, target)),
      ]),
    );
    paths['*'] ??= [path.resolve(baseUrl, '*')];
    resolverOptions.paths = paths;
  }

  const defaultedToNode10 =
    options.moduleResolution === undefined &&
    (options.module === ModuleKind.CommonJS ||
      (options.module === undefined &&
        (options.target === undefined ||
          options.target < ScriptTarget.ES2015)));
  if (
    options.moduleResolution === ModuleResolutionKind.Node10 ||
    defaultedToNode10
  ) {
    // Bundler without package maps preserves Node10 package subpath lookup.
    resolverOptions.moduleResolution = ModuleResolutionKind.Bundler;
    resolverOptions.resolvePackageJsonExports = false;
    resolverOptions.resolvePackageJsonImports = false;
    resolverOptions.resolveJsonModule ??=
      options.module === ModuleKind.Node20 ||
      options.module === ModuleKind.NodeNext;
  }
  return resolverOptions;
}

function resolveReferenceTsConfig(base: string, referencePath: string): string {
  const target = path.resolve(base, referencePath);
  return path.extname(target) ? target : path.join(target, 'tsconfig.json');
}

async function loadTsConfigProjects(
  tsconfig: string,
  api: API,
  resolvers: Set<ModuleResolver>,
): Promise<TsConfigProject[]> {
  const seen = new Set<string>();
  const projects: TsConfigProject[] = [];

  async function visit(current: string) {
    const fullPath = path.resolve(current);
    if (seen.has(fullPath)) {
      return;
    }
    seen.add(fullPath);

    const { config, error } = await api.readConfigFile(fullPath);
    if (error) {
      throw new Error(error.text);
    }
    const dir = path.dirname(fullPath);
    const { options, projectReferences } = await api.parseJsonConfigFileContent(
      config,
      { configDirectory: dir },
    );
    const resolverOptions = getResolverOptions(options);
    const resolver = await api.createModuleResolver(resolverOptions);
    resolvers.add(resolver);
    projects.push({ dir, options: resolverOptions, resolver });

    for (const reference of projectReferences ?? []) {
      await visit(resolveReferenceTsConfig(dir, reference.path));
    }
  }

  await visit(tsconfig);
  return projects;
}

function isInsidePath(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    !path.isAbsolute(relative) &&
    relative !== '..' &&
    !relative.startsWith('..' + path.sep)
  );
}

function findProjectForContext(
  projects: TsConfigProject[],
  context: string,
): TsConfigProject {
  let selected: TsConfigProject | undefined;
  for (const project of projects) {
    if (
      isInsidePath(project.dir, context) &&
      (!selected || project.dir.length > selected.dir.length)
    ) {
      selected = project;
    }
  }
  return selected || projects[0];
}

function findNearestTsConfig(
  context: string,
  cache: Map<string, string | null>,
): string | null {
  let current = context;
  const visited: string[] = [];
  let result: string | null = null;
  while (true) {
    if (cache.has(current)) {
      result = cache.get(current)!;
      break;
    }
    visited.push(current);
    const tsconfig = path.join(current, 'tsconfig.json');
    try {
      if (statSync(tsconfig).isFile()) {
        result = tsconfig;
        break;
      }
    } catch {}
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  for (const dir of visited) {
    cache.set(dir, result);
  }
  return result;
}

function createTsConfigResolver(
  options: ParseOptions,
  api: API,
  resolvers: Set<ModuleResolver>,
): DependencyResolver {
  const projectCache = new Map<string, Promise<TsConfigProject[]>>();
  const contextProjectCache = new Map<string, Promise<TsConfigProject>>();
  const nearestTsConfigCache = new Map<string, string | null>();
  const packageModeCache = new Map<string, ResolutionMode>();
  const resolutionCache = new Map<string, Promise<string | null>>();
  const pathAliasResolvers = new WeakMap<
    TsConfigProject,
    Promise<ModuleResolver>
  >();
  let defaultProject: Promise<TsConfigProject> | undefined;

  async function getProject(context: string): Promise<TsConfigProject> {
    let selected = contextProjectCache.get(context);
    if (!selected) {
      selected = (async () => {
        const tsconfig =
          options.tsconfig ||
          findNearestTsConfig(context, nearestTsConfigCache);
        if (!tsconfig) {
          defaultProject ??= (async () => {
            const compilerOptions = {
              module: ModuleKind.NodeNext,
              moduleResolution: ModuleResolutionKind.NodeNext,
              allowJs: true,
            };
            const resolver = await api.createModuleResolver(compilerOptions);
            resolvers.add(resolver);
            return { dir: options.cwd, options: compilerOptions, resolver };
          })();
          return defaultProject;
        }
        let projects = projectCache.get(tsconfig);
        if (!projects) {
          projects = loadTsConfigProjects(tsconfig, api, resolvers);
          projectCache.set(tsconfig, projects);
        }
        return findProjectForContext(await projects, context);
      })();
      contextProjectCache.set(context, selected);
    }
    return selected;
  }

  function getPackageMode(context: string): ResolutionMode {
    const visited: string[] = [];
    let current = context;
    let mode: ResolutionMode = 'require';
    while (true) {
      const cached = packageModeCache.get(current);
      if (cached) {
        mode = cached;
        break;
      }
      visited.push(current);
      try {
        mode =
          readJsonSync(path.join(current, 'package.json')).type === 'module'
            ? 'import'
            : 'require';
        break;
      } catch {}
      const parent = path.dirname(current);
      if (parent === current || path.basename(current) === 'node_modules') {
        break;
      }
      current = parent;
    }
    for (const dir of visited) {
      packageModeCache.set(dir, mode);
    }
    return mode;
  }

  async function getFileMode(filename: string): Promise<ResolutionMode> {
    const extension = path.extname(filename);
    if (extension === '.mts' || extension === '.mjs') {
      return 'import';
    }
    if (extension === '.cts' || extension === '.cjs') {
      return 'require';
    }
    const project = await getProject(path.dirname(filename));
    const module = project.options.module;
    if (module === ModuleKind.CommonJS) {
      return 'require';
    }
    if (
      module === undefined &&
      project.options.resolvePackageJsonExports !== false &&
      (project.options.moduleResolution === ModuleResolutionKind.Bundler ||
        (project.options.target !== undefined &&
          project.options.target >= ScriptTarget.ES2015))
    ) {
      return 'import';
    }
    if (
      module !== undefined &&
      module !== ModuleKind.Node20 &&
      module !== ModuleKind.NodeNext
    ) {
      return 'import';
    }
    return getPackageMode(path.dirname(filename));
  }

  async function resolve(
    context: string,
    request: string,
    extensions: string[],
    mode?: ResolutionMode,
  ): Promise<string | null> {
    if (isBuiltin(request)) {
      return request;
    }
    // Entry globs already identify concrete files; do not substitute .mts for .mjs.
    if (mode === undefined && path.isAbsolute(request)) {
      return simpleResolver(context, request, extensions);
    }
    const project = await getProject(context);
    if (request.startsWith('#')) {
      // Explicit tsconfig paths take precedence over package imports. Resolve
      // them separately so a failed alias cannot select a different map target.
      const matchesPathAlias = Object.keys(project.options.paths ?? {}).some(
        (key) => {
          const star = key.indexOf('*');
          return star === -1
            ? key === request
            : request.length >= key.length - 1 &&
                request.startsWith(key.slice(0, star)) &&
                request.endsWith(key.slice(star + 1));
        },
      );
      if (matchesPathAlias) {
        let pathAliases = pathAliasResolvers.get(project);
        if (!pathAliases) {
          pathAliases = api
            .createModuleResolver({
              ...project.options,
              resolvePackageJsonImports: false,
            })
            .then((resolver) => {
              resolvers.add(resolver);
              return resolver;
            });
          pathAliasResolvers.set(project, pathAliases);
        }
        const { resolvedModule } = await (
          await pathAliases
        ).resolveModuleName(
          request,
          context,
          mode === 'import' ? ModuleKind.ESNext : ModuleKind.CommonJS,
        );
        if (
          resolvedModule &&
          !/\.d\.(ts|mts|cts)$/.test(resolvedModule.resolvedFileName)
        ) {
          return resolvedModule.resolvedFileName;
        }
      }
      const selected = await resolveRuntimeModule(
        request,
        context,
        mode ?? 'require',
        project.options.customConditions,
      );
      if (!selected || isBuiltin(selected)) {
        return selected ?? null;
      }
      // Node chooses conditions, arrays and patterns. TypeScript may substitute
      // .ts for the selected .js target, but must not choose another map entry.
      const { resolvedModule } = await project.resolver.resolveModuleName(
        selected,
        context,
        mode === 'import' ? ModuleKind.ESNext : ModuleKind.CommonJS,
      );
      if (
        resolvedModule &&
        !/\.d\.(ts|mts|cts)$/.test(resolvedModule.resolvedFileName)
      ) {
        return resolvedModule.resolvedFileName;
      }
      return simpleResolver(context, selected, extensions, mode);
    }
    const { resolvedModule } = await project.resolver.resolveModuleName(
      request,
      context,
      mode === 'import' ? ModuleKind.ESNext : ModuleKind.CommonJS,
    );
    const filename = resolvedModule?.resolvedFileName;
    const declaration = filename?.match(/\.d\.(ts|mts|cts)$/);
    if (filename && !declaration) {
      return filename;
    }
    const usePackageMaps = project.options.resolvePackageJsonExports !== false;
    if (
      usePackageMaps &&
      (declaration ||
        (!filename && !path.isAbsolute(request) && !request.startsWith('.')))
    ) {
      const exported = await resolveRuntimeModule(
        request,
        context,
        mode ?? 'require',
        project.options.customConditions,
      );
      if (exported !== undefined) {
        return exported;
      }
    }
    if (filename && declaration) {
      if (!usePackageMaps && resolvedModule?.isExternalLibraryImport) {
        // Legacy resolution deliberately ignores package exports, including
        // when only its declaration was selected by the native resolver.
        let dir = path.dirname(filename);
        while (true) {
          try {
            const pkg = readJsonSync(path.join(dir, 'package.json'));
            const main = pkg.module || pkg.main;
            if (typeof main === 'string') {
              const legacy = await simpleResolver(
                context,
                path.resolve(dir, main),
                extensions,
                mode,
              );
              if (legacy) {
                return legacy;
              }
            }
            break;
          } catch {}
          const parent = path.dirname(dir);
          if (parent === dir) {
            break;
          }
          dir = parent;
        }
      }
      const runtimeExtension =
        declaration[1] === 'mts'
          ? '.mjs'
          : declaration[1] === 'cts'
            ? '.cjs'
            : '.js';
      const runtime = await simpleResolver(
        context,
        filename.slice(0, -declaration[0].length) + runtimeExtension,
        extensions,
      );
      if (runtime) {
        return runtime;
      }
    }
    const fallback = await simpleResolver(context, request, extensions, mode);
    if (fallback === null && filename && declaration) {
      return simpleResolver(
        context,
        filename.slice(0, -declaration[0].length),
        extensions,
        mode,
      );
    }
    return fallback;
  }

  return {
    getFileMode,
    async getDynamicMode(filename) {
      if (['.ts', '.tsx', '.mts', '.cts'].includes(path.extname(filename))) {
        const project = await getProject(path.dirname(filename));
        if (project.options.module === ModuleKind.CommonJS) {
          return 'require';
        }
      }
      return 'import';
    },
    resolve: (context, request, extensions, mode) => {
      const key = JSON.stringify([context, request, extensions, mode]);
      let result = resolutionCache.get(key);
      if (!result) {
        result = resolve(context, request, extensions, mode);
        resolutionCache.set(key, result);
      }
      return result;
    },
  };
}

type DependencyRequest = Pick<Dependency, 'request' | 'kind'> & {
  mode?: ResolutionMode;
};
type LocatedDependencyRequest = DependencyRequest & { position: number };

const transformCompilerOptions: RawCompilerOptions = {
  target: ScriptTarget.ESNext,
  module: ModuleKind.ESNext,
  jsx: JsxEmit.Preserve,
  verbatimModuleSyntax: false,
};

function transformFileName(filename: string): string {
  // A placeholder avoids declaration-file emit errors and CommonJS lowering
  // for .cts files while retaining TypeScript's TS versus TSX parsing rules.
  return path.extname(filename) === '.tsx' ? 'module.tsx' : 'module.ts';
}

function collectDependencyRequests(
  source: SourceFile,
  skipDynamicImports: boolean,
  fileMode: ResolutionMode,
  dynamicMode: ResolutionMode,
  enableComments: boolean,
): LocatedDependencyRequest[] {
  const requests: LocatedDependencyRequest[] = [];

  function hasIgnoreComment(node: Node): boolean {
    return (
      getLeadingCommentRanges(source.text, node.getFullStart())?.some(
        ({ pos, end }) => source.text.slice(pos, end).includes('@dpdm-ignore'),
      ) ?? false
    );
  }

  function isIgnored(node: Node): boolean {
    if (hasIgnoreComment(node)) {
      return true;
    }
    if (isCallExpression(node)) {
      let current = node.parent;
      while (current && current.kind !== SyntaxKind.SourceFile) {
        if (isStatement(current)) {
          return hasIgnoreComment(current);
        }
        current = current.parent;
      }
    }
    return false;
  }

  function visit(node: Node): void {
    let specifier: StringLiteral | undefined;
    let kind: DependencyKind | undefined;
    if (isImportDeclaration(node) && isStringLiteral(node.moduleSpecifier)) {
      specifier = node.moduleSpecifier;
      kind = DependencyKind.StaticImport;
    } else if (
      isExportDeclaration(node) &&
      node.moduleSpecifier &&
      isStringLiteral(node.moduleSpecifier)
    ) {
      specifier = node.moduleSpecifier;
      kind = DependencyKind.StaticExport;
    } else if (isCallExpression(node)) {
      const { expression, arguments: args } = node;
      if (
        (args.length === 1 || args.length === 2) &&
        isStringLiteral(args[0])
      ) {
        if (
          (expression.kind === SyntaxKind.ImportKeyword ||
            (isMetaProperty(expression) &&
              expression.keywordToken === SyntaxKind.ImportKeyword &&
              expression.name.text === 'source')) &&
          !skipDynamicImports
        ) {
          specifier = args[0];
          kind = DependencyKind.DynamicImport;
        } else if (
          args.length === 1 &&
          isIdentifier(expression) &&
          expression.text === 'require'
        ) {
          specifier = args[0];
          kind = DependencyKind.CommonJS;
        }
      }
    }
    if (
      specifier &&
      kind !== undefined &&
      (!enableComments || !isIgnored(node))
    ) {
      requests.push({
        request: specifier.text,
        kind,
        mode:
          kind === DependencyKind.CommonJS
            ? 'require'
            : kind === DependencyKind.DynamicImport
              ? dynamicMode
              : fileMode,
        position: specifier.getStart(source),
      });
    }
    node.forEachChild(visit);
  }

  source.forEachChild(visit);
  return requests;
}

async function filterEmittedRequests(
  source: SourceFile,
  requests: LocatedDependencyRequest[],
  api: API,
): Promise<DependencyRequest[]> {
  const { sourceMapText } = await api.transpileModule(source.text, {
    fileName: transformFileName(source.fileName),
    compilerOptions: {
      ...transformCompilerOptions,
      sourceMap: true,
    },
  });
  if (!sourceMapText) {
    throw new Error(
      `TypeScript did not emit a source map for ${source.fileName}`,
    );
  }

  // Match the original literal positions so repeated requests remain distinct
  // and ignore comments stay attached to the original statements.
  const { decode } = await import('@jridgewell/sourcemap-codec');
  const { mappings } = JSON.parse(sourceMapText) as { mappings: string };
  const unmapped = new Set(requests.map(({ position }) => position));
  const lineStarts = source.getLineStarts();
  for (const line of decode(mappings)) {
    for (const segment of line) {
      if (segment.length !== 1) {
        const position = lineStarts[segment[2]] + segment[3];
        if (unmapped.delete(position) && unmapped.size === 0) {
          return requests;
        }
      }
    }
  }
  return requests.filter(({ position }) => !unmapped.has(position));
}

async function readDependencyRequests(
  id: string,
  options: ParseOptions,
  api: API,
  resolver: DependencyResolver,
): Promise<DependencyRequest[]> {
  const [fileMode, dynamicMode] = await Promise.all([
    resolver.getFileMode(id),
    resolver.getDynamicMode(id),
  ]);
  const transform =
    options.transform &&
    ['.ts', '.tsx', '.mts', '.cts'].includes(path.extname(id));
  let parsed: Awaited<ReturnType<API['createSourceFile']>>;
  if (transform && !options.enableComments) {
    const { outputText } = await api.transpileModule(
      await readFile(id, 'utf8'),
      {
        fileName: transformFileName(id),
        compilerOptions: {
          ...transformCompilerOptions,
          sourceMap: false,
          removeComments: true,
        },
      },
    );
    parsed = await api.createSourceFile(id, outputText);
  } else {
    parsed = await api.createSourceFileFromFile(id);
  }
  try {
    const { sourceFile } = parsed;
    const requests = collectDependencyRequests(
      sourceFile,
      options.skipDynamicImports,
      fileMode,
      dynamicMode,
      options.enableComments,
    );
    if (requests.length && transform && options.enableComments) {
      return await filterEmittedRequests(sourceFile, requests, api);
    }
    return requests;
  } finally {
    await parsed.dispose();
  }
}

async function finishJobs<T>(jobs: Promise<T>[]): Promise<T[]> {
  // The shared API can close after every sibling has finished, including on errors.
  return (await Promise.allSettled(jobs)).map((result) => {
    if (result.status === 'rejected') {
      throw result.reason;
    }
    return result.value;
  });
}

async function parseTreeRecursive(
  context: string,
  request: string,
  options: ParseOptions,
  output: DependencyTree,
  resolver: DependencyResolver,
  api: API,
  mode?: ResolutionMode,
): Promise<string | null> {
  const id = await resolver.resolve(context, request, options.extensions, mode);
  if (!id || Object.hasOwn(output, id)) {
    return id;
  }
  if (!testRegExp(options.include, id) || testRegExp(options.exclude, id)) {
    output[id] = null;
    return id;
  }
  if (options.js.indexOf(path.extname(id)) === -1) {
    output[id] = [];
    return id;
  }
  options.onProgress('start', id);
  const dependencies: Dependency[] = (output[id] = []);
  const newContext = path.dirname(id);
  const requests = await readDependencyRequests(id, options, api, resolver);
  const jobs = requests.map(({ request, kind, mode }) => {
    dependencies.push({ issuer: id, request, kind, id: null });
    return parseTreeRecursive(
      newContext,
      request,
      options,
      output,
      resolver,
      api,
      mode,
    );
  });
  try {
    options.onProgress('end', id);
  } finally {
    const ids = await finishJobs(jobs);
    ids.forEach((id, index) => (dependencies[index].id = id));
  }
  return id;
}

/**
 * @param entries - the entry glob list
 * @param options
 */
export async function parseDependencyTree(
  entries: string[] | string,
  options: Partial<ParseOptions>,
): Promise<DependencyTree> {
  return (await parseDependencyTreeWithEntries(entries, options)).tree;
}

/** @internal Reuse the resolved roots when the CLI presents the analysis. */
export async function parseDependencyTreeWithEntries(
  entries: string[] | string,
  options: Partial<ParseOptions>,
): Promise<{ tree: DependencyTree; entries: string[] }> {
  const patterns = Array.isArray(entries) ? entries : [entries];
  const output: DependencyTree = {};
  const fullOptions = normalizeOptions(options);
  const api = new API();
  const resolvers = new Set<ModuleResolver>();
  const resolver = createTsConfigResolver(fullOptions, api, resolvers);
  let roots: (string | null)[][];
  try {
    roots = await finishJobs(
      patterns.map(async (entry) => {
        const matches = await globFiles(entry, fullOptions.cwd);
        return finishJobs(
          matches.map((filename) =>
            parseTreeRecursive(
              fullOptions.cwd,
              path.resolve(fullOptions.cwd, filename),
              fullOptions,
              output,
              resolver,
              api,
            ),
          ),
        );
      }),
    );
  } finally {
    try {
      await finishJobs(Array.from(resolvers, (resolver) => resolver.dispose()));
    } finally {
      await api.close();
    }
  }
  const resolvedEntries = [
    ...new Set(roots.flat().filter((id) => id !== null)),
  ];
  return {
    tree: fullOptions.context
      ? shortenTree(fullOptions.context, output)
      : output,
    entries: fullOptions.context
      ? resolvedEntries.map((id) => relativePath(fullOptions.context, id))
      : resolvedEntries,
  };
}
