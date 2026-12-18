import { execFileSync } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const versionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/;

function parseVersion(version) {
  const match = typeof version === 'string' && version.match(versionPattern);
  if (!match) {
    throw new Error(
      `Expected a standard or rc.N version, received ${JSON.stringify(version)}`,
    );
  }
  const parts = match
    .slice(1)
    .map((value) => (value === undefined ? undefined : Number(value)));
  if (
    parts.some((value) => value !== undefined && !Number.isSafeInteger(value))
  ) {
    throw new Error('Version numbers must be safe integers');
  }
  return parts;
}

function increment(number) {
  if (!Number.isSafeInteger(number + 1)) {
    throw new Error('Version number increment exceeds the safe integer range');
  }
  return number + 1;
}

export function getReleasePlan({
  currentVersion,
  distTag,
  bump,
  branch,
  defaultBranch,
  refType = 'branch',
  existingVersions = [],
}) {
  if (refType !== 'branch' || !branch || !defaultBranch) {
    throw new Error('Select a branch to release, with a known default branch');
  }
  if (distTag !== 'rc' && distTag !== 'latest') {
    throw new Error('dist-tag must be rc or latest');
  }
  if (branch !== defaultBranch && distTag !== 'rc') {
    throw new Error(
      'Only the default branch can publish standard releases; other branches must use rc',
    );
  }
  const change = bump === '' || bump === 'none' ? undefined : bump;
  if (change !== undefined && !['patch', 'minor', 'major'].includes(change)) {
    throw new Error('Version change must be none, patch, minor or major');
  }
  let [major, minor, patch, rc] = parseVersion(currentVersion);
  if (distTag === 'latest' && change === undefined && rc === undefined) {
    throw new Error(
      'Publishing latest without a version change requires a current rc.N version',
    );
  }

  if (change === 'major') {
    if (distTag === 'rc' || rc === undefined || minor !== 0 || patch !== 0) {
      major = increment(major);
    }
    minor = 0;
    patch = 0;
  } else if (change === 'minor') {
    if (distTag === 'rc' || rc === undefined || patch !== 0) {
      minor = increment(minor);
    }
    patch = 0;
  } else if (change === 'patch' && (distTag === 'rc' || rc === undefined)) {
    patch = increment(patch);
  }

  const core = `${major}.${minor}.${patch}`;
  let version = core;
  if (distTag === 'rc') {
    let nextRc = 0;
    if (change === undefined) {
      let lastRc = rc ?? -1;
      for (const existing of existingVersions) {
        const match =
          typeof existing === 'string' && existing.match(versionPattern);
        if (
          match &&
          match[4] !== undefined &&
          match.slice(1, 4).join('.') === core
        ) {
          const number = Number(match[4]);
          if (!Number.isSafeInteger(number)) {
            throw new Error(
              'Existing RC number exceeds the safe integer range',
            );
          }
          lastRc = Math.max(lastRc, number);
        }
      }
      nextRc = increment(lastRc);
    }
    version += `-rc.${nextRc}`;
  }
  if (existingVersions.includes(version)) {
    throw new Error(
      `Version ${version} already exists; choose another version change`,
    );
  }
  return {
    version,
    distTag,
    gitTag: `v${version}`,
    prerelease: distTag === 'rc',
  };
}

function publishedVersions(name) {
  try {
    const result = JSON.parse(
      execFileSync('npm', ['view', name, 'versions', '--json'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
    return Array.isArray(result) ? result : result ? [result] : [];
  } catch (error) {
    let code;
    try {
      code = JSON.parse(String(error.stdout)).error?.code;
    } catch {}
    if (code === 'E404') {
      return [];
    }
    throw new Error(
      'Could not check published npm versions; no release was prepared',
    );
  }
}

async function main() {
  const manifest = JSON.parse(await readFile('package.json', 'utf8'));
  const options = {
    currentVersion: manifest.version,
    distTag: process.env.RELEASE_DIST_TAG,
    bump: process.env.RELEASE_BUMP,
    branch: process.env.GITHUB_REF_NAME,
    defaultBranch: process.env.DEFAULT_BRANCH,
    refType: process.env.GITHUB_REF_TYPE,
  };
  // Reject invalid refs and channel choices before querying Git or npm.
  getReleasePlan(options);
  const tags = execFileSync('git', ['tag', '--list'], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
    .map((tag) => tag.replace(/^v/, ''));
  const plan = getReleasePlan({
    ...options,
    existingVersions: [...tags, ...publishedVersions(manifest.name)],
  });
  console.log(
    `${manifest.version} -> ${plan.version} (npm tag: ${plan.distTag})`,
  );
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(
      process.env.GITHUB_OUTPUT,
      Object.entries(plan)
        .map(([key, value]) => `${key}=${value}\n`)
        .join(''),
    );
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      `Release plan: **${plan.version}**, npm dist-tag **${plan.distTag}**, branch \`${options.branch}\`.\n`,
    );
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
