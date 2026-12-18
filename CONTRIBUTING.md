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
  npm run test:release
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

Maintenance targets 5.x. Bug fixes and dependency security updates are not
backported to 4.x.

## Releases

After CI passes, run the GitHub Actions **Release** workflow and select the
branch to publish using **Run workflow → Branch** (or `gh workflow run` with
`--ref`). Select the npm `dist-tag` and optional version change:

| Branch         | dist-tag  | Version change                                 |
| -------------- | --------- | ---------------------------------------------- |
| Default branch | `latest`  | `none` (RC only), `patch`, `minor`, or `major` |
| Default branch | `rc`      | `none`, `patch`, `minor`, or `major`           |
| Other branches | `rc` only | `none`, `patch`, `minor`, or `major`           |

The defaults are `dist-tag=rc` and `version=none`. For RC releases, `none` adds
or increments the RC suffix on the current core version. An explicit RC change
increments the core version first and resets the suffix to `rc.0`.

For `latest`, `none` requires the current version to be `x.y.z-rc.N` and removes
that suffix without changing the core version. The resulting standard version
must not already exist in npm or Git tags. Explicit standard-release changes use
npm's version rules, including promotion of an existing RC to its standard
version.

| Current version | dist-tag | Change  | New version  |
| --------------- | -------- | ------- | ------------ |
| `4.3.0`         | `rc`     | `none`  | `4.3.0-rc.0` |
| `4.3.0-rc.2`    | `rc`     | `none`  | `4.3.0-rc.3` |
| `4.3.0-rc.2`    | `rc`     | `patch` | `4.3.1-rc.0` |
| `4.3.0-rc.2`    | `rc`     | `minor` | `4.4.0-rc.0` |
| `4.3.0-rc.2`    | `rc`     | `major` | `5.0.0-rc.0` |
| `4.3.0-rc.2`    | `latest` | `patch` | `4.3.0`      |
| `5.0.0-rc.1`    | `latest` | `none`  | `5.0.0`      |

For example, release an RC from the current development branch:

```bash
gh workflow run release.yml --ref codex/typescript-7.1 -f dist-tag=rc
gh workflow run release.yml --ref codex/typescript-7.1 -f dist-tag=rc -f version=minor
```

To promote the current RC on `master` to its standard version:

```bash
gh workflow run release.yml --ref master -f dist-tag=latest -f version=none
```

All branches share npm versions and Git tags. For RC releases without a version
change, the workflow uses the next RC number beyond the existing Git and npm
versions of the same core version. Explicit RC changes keep `rc.0` and fail if
that version already exists; standard-version collisions also fail before any
version commit. Releases run serially and push only their version commit and
tag.

The workflow validates release rules, runs tests, checks types, builds the
package, commits the version, publishes to npm with provenance and the chosen
dist-tag, and creates a GitHub release. RC releases are marked as prereleases
and do not replace GitHub's latest release.
The workflow runs validation once before publishing. Direct `npm publish`
continues to run the `prepublishOnly` checks.

Close issues only after the fix has landed on the default branch. For released
fixes or features, include the released version in the closing comment.
