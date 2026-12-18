# Contributing

Thanks for helping improve dpdm.

Use an up-to-date Node.js 24 release for local development to match CI.
CI also checks the minimum supported Node.js 22.12.0, Node.js 26, and Windows.
Development tools are installed with Node.js 24 before CI switches to the
target runtime; the latest lint-staged requires a newer Node.js than the
package's minimum runtime.

## Maintenance Standards

- Keep changes focused on one bug fix, feature, or maintenance concern.
- Preserve existing CLI behavior unless a breaking change is intentional and documented.
- Add or update tests for parser, resolver, circular dependency, or output behavior changes.
- Run the relevant checks before merging:

  ```bash
  npm run test -- --run
  npm run typecheck
  npm run build
  npm run check:package
  ```

- Production builds use `tsconfig.build.json` and omit tests. Keep test files in
  `src` so `npm run typecheck` still checks them. Published runtime sources are
  included for source maps; tests are excluded from the package.

- Run Prettier for touched files, or verify formatting with:

  ```bash
  npx prettier --check <files>
  ```

## Versioning

dpdm follows semantic versioning:

- Patch: bug fixes and documentation-only changes.
- Minor: backward-compatible features and CLI options.
- Major: breaking CLI, API, output, or dependency-resolution behavior.

## Releases

Use the GitHub Actions release workflow from the default branch after CI is
green. Choose the version bump type (`patch`, `minor`, or `major`) according to
the rules above. The workflow runs tests, checks types, builds the package,
bumps the version, creates a tag, publishes to npm with provenance, and creates
a GitHub release.
The workflow runs validation once before publishing. Direct `npm publish`
continues to run the `prepublishOnly` checks.

Close issues only after the fix has landed on the default branch. For released
fixes or features, include the released version in the closing comment.
