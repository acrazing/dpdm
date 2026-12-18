import { createHash } from 'node:crypto';
import * as module from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const prefix = 'dpdm-resolve:';
let registered = false;

function prepareRequest(specifier: string, context: module.ResolveHookContext) {
  const prefix = 'dpdm-resolve:';
  if (!specifier.startsWith(prefix)) {
    return undefined;
  }
  const { request, parentURL, mode, conditions } = JSON.parse(
    decodeURIComponent(specifier.slice(prefix.length)),
  );
  return {
    request,
    context: {
      ...context,
      parentURL,
      conditions: [
        ...new Set([
          ...context.conditions.filter(
            (condition) =>
              condition !== 'import' &&
              condition !== 'require' &&
              condition !== 'types',
          ),
          'node',
          mode,
          ...conditions.filter((condition: string) => condition !== 'types'),
        ]),
      ],
    },
  };
}

function resolutionResult(url: string) {
  return {
    url:
      'data:text/javascript,' +
      encodeURIComponent('export default ' + JSON.stringify(url)),
    shortCircuit: true,
  };
}

function packageImportFallback(request: string, error: unknown) {
  const failure = error as { code?: string; url?: unknown } | undefined;
  if (
    request.startsWith('#') &&
    failure &&
    (failure.code === 'ERR_MODULE_NOT_FOUND' ||
      failure.code === 'ERR_UNSUPPORTED_DIR_IMPORT') &&
    typeof failure.url === 'string' &&
    failure.url.startsWith('file:')
  ) {
    // Node already selected and validated the imports target. Let dpdm apply
    // its extension/index lookup without reimplementing package-map matching.
    return failure.url;
  }
  return undefined;
}

function registerResolver() {
  if (typeof module.registerHooks === 'function') {
    module.registerHooks({
      resolve(specifier, context, nextResolve) {
        const prepared = prepareRequest(specifier, context);
        if (!prepared) {
          return nextResolve(specifier, context);
        }
        try {
          const result = nextResolve(prepared.request, prepared.context);
          return resolutionResult(result.url);
        } catch (error) {
          const target = packageImportFallback(prepared.request, error);
          if (target) return resolutionResult(target);
          throw error;
        }
      },
    });
  } else {
    const hook = `
      const prepareRequest = ${prepareRequest.toString()};
      const resolutionResult = ${resolutionResult.toString()};
      const packageImportFallback = ${packageImportFallback.toString()};
      export async function resolve(specifier, context, nextResolve) {
        const prepared = prepareRequest(specifier, context);
        if (!prepared) return nextResolve(specifier, context);
        try {
          const result = await nextResolve(prepared.request, prepared.context);
          return resolutionResult(result.url);
        } catch (error) {
          const target = packageImportFallback(prepared.request, error);
          if (target) return resolutionResult(target);
          throw error;
        }
      }
    `;
    module.register(
      'data:text/javascript,' + encodeURIComponent(hook),
      import.meta.url,
    );
  }
  registered = true;
}

/**
 * Resolve runtime exports without loading or evaluating the requested module.
 * Null means an authoritative package-map denial; undefined permits legacy fallback.
 */
export async function resolveRuntimeModule(
  request: string,
  context: string,
  mode: 'import' | 'require',
  conditions: readonly string[] = [],
): Promise<string | null | undefined> {
  if (!registered) {
    registerResolver();
  }
  const conditionKey = createHash('sha256')
    .update(JSON.stringify(conditions))
    .digest('hex');
  const specifier =
    prefix +
    encodeURIComponent(
      JSON.stringify({
        request,
        parentURL: pathToFileURL(
          path.join(context, `__dpdm_resolve_${mode}_${conditionKey}.mjs`),
        ).href,
        mode,
        conditions,
      }),
    );
  try {
    // A data URL keeps the synthetic import with Node's native loader, including
    // when the calling application runs inside a module runner such as Vitest.
    const facade =
      'data:text/javascript,' +
      encodeURIComponent(
        'export { default } from ' + JSON.stringify(specifier),
      );
    const { default: url } = (await import(facade)) as { default: string };
    return url.startsWith('file:')
      ? fileURLToPath(url)
      : module.isBuiltin(url)
        ? url
        : null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' ||
      code === 'ERR_PACKAGE_IMPORT_NOT_DEFINED' ||
      code === 'ERR_INVALID_PACKAGE_TARGET'
    ) {
      return null;
    }
    return undefined;
  }
}
