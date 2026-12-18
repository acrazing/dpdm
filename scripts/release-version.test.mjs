import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getReleasePlan } from './release-version.mjs';

function release(currentVersion, options = {}) {
  return getReleasePlan({
    currentVersion,
    distTag: 'rc',
    branch: 'master',
    defaultBranch: 'master',
    ...options,
  });
}

function expected(version, distTag = 'rc') {
  return {
    version,
    distTag,
    gitTag: `v${version}`,
    prerelease: distTag === 'rc',
  };
}

describe('RC version selection', () => {
  for (const bump of [undefined, '', 'none']) {
    it(`starts RC numbering on the current version when bump=${String(bump)}`, () => {
      assert.deepEqual(release('4.3.0', { bump }), expected('4.3.0-rc.0'));
    });
  }

  for (const [current, next] of [
    ['0.0.0', '0.0.0-rc.0'],
    ['4.3.0-rc.0', '4.3.0-rc.1'],
    ['4.3.0-rc.9', '4.3.0-rc.10'],
  ]) {
    it(`continues ${current} as ${next} without increasing the core version`, () => {
      assert.deepEqual(release(current), expected(next));
    });
  }

  for (const [current, bump, next] of [
    ['4.3.0', 'patch', '4.3.1-rc.0'],
    ['4.3.0', 'minor', '4.4.0-rc.0'],
    ['4.3.0', 'major', '5.0.0-rc.0'],
    ['4.3.0-rc.12', 'patch', '4.3.1-rc.0'],
    ['4.3.0-rc.12', 'minor', '4.4.0-rc.0'],
    ['4.3.0-rc.12', 'major', '5.0.0-rc.0'],
    ['4.0.0-rc.12', 'minor', '4.1.0-rc.0'],
    ['4.0.0-rc.12', 'major', '5.0.0-rc.0'],
  ]) {
    it(`applies ${bump} to ${current} and restarts RC numbering at zero`, () => {
      assert.deepEqual(release(current, { bump }), expected(next));
    });
  }
});

describe('standard version selection', () => {
  for (const [current, bump, next] of [
    ['4.3.0', 'patch', '4.3.1'],
    ['4.3.0', 'minor', '4.4.0'],
    ['4.3.0', 'major', '5.0.0'],
    ['4.3.0-rc.2', 'patch', '4.3.0'],
    ['4.3.0-rc.2', 'minor', '4.3.0'],
    ['4.3.1-rc.2', 'minor', '4.4.0'],
    ['4.0.0-rc.2', 'major', '4.0.0'],
    ['4.3.0-rc.2', 'major', '5.0.0'],
  ]) {
    it(`releases ${current} with ${bump} as ${next}`, () => {
      assert.deepEqual(
        release(current, { distTag: 'latest', bump }),
        expected(next, 'latest'),
      );
    });
  }

  for (const bump of [undefined, '', 'none']) {
    it(`promotes an RC without changing its core version when bump=${String(bump)}`, () => {
      for (const [current, next] of [
        ['0.0.0-rc.0', '0.0.0'],
        ['4.3.1-rc.12', '4.3.1'],
        ['5.0.0-rc.1', '5.0.0'],
      ]) {
        assert.deepEqual(
          release(current, { distTag: 'latest', bump }),
          expected(next, 'latest'),
        );
      }
    });

    it(`requires an RC to omit a standard-release bump when bump=${String(bump)}`, () => {
      assert.throws(() => release('4.3.0', { distTag: 'latest', bump }));
    });
  }

  it('requires an exact rc.N version to promote without a bump', () => {
    for (const currentVersion of [
      '4.3.0-beta.1',
      '4.3.0-rc',
      '4.3.0-rc.01',
      '4.3.0-rc.1.extra',
      '4.3.0-rc.1+metadata',
    ]) {
      assert.throws(() =>
        release(currentVersion, { distTag: 'latest', bump: 'none' }),
      );
    }
  });
});

describe('existing published and Git versions', () => {
  for (const [currentVersion, existingVersions, next] of [
    ['4.3.0', ['4.3.0-rc.0', '4.3.0-rc.4'], '4.3.0-rc.5'],
    ['4.3.0-rc.2', ['4.3.0-rc.7'], '4.3.0-rc.8'],
    ['4.3.0-rc.8', ['4.3.0-rc.2'], '4.3.0-rc.9'],
    [
      '4.3.0',
      ['4.3.0-rc.9', '4.3.0-rc.2', '4.3.0-rc.10', '4.3.0-rc.10'],
      '4.3.0-rc.11',
    ],
    ['4.3.0-rc.2', ['4.4.0-rc.99', '5.0.0-rc.100'], '4.3.0-rc.3'],
  ]) {
    it(`continues ${currentVersion} above the highest matching RC as ${next}`, () => {
      assert.deepEqual(
        release(currentVersion, { existingVersions }),
        expected(next),
      );
    });
  }

  it('ignores unrelated or unsupported version metadata while finding the next RC', () => {
    const existingVersions = Object.freeze([
      '4.3.0',
      '4.3.0-beta.99',
      '4.3.0-rc.99+build',
      '4.3.0-rc.99.extra',
      '4.3.0-rc.not-a-number',
      '4.3.0-rc.01',
      'not-a-version',
      '4.3.0-rc.4',
    ]);
    assert.deepEqual(
      release('4.3.0', { existingVersions }),
      expected('4.3.0-rc.5'),
    );
  });

  it('rejects a collision when an explicit bump must reset RC numbering to zero', () => {
    assert.throws(() =>
      release('4.3.0-rc.2', {
        bump: 'minor',
        existingVersions: ['4.4.0-rc.0'],
      }),
    );
  });

  it('still resets an explicit RC bump to zero when only later RC numbers exist', () => {
    assert.deepEqual(
      release('4.3.0-rc.2', {
        bump: 'minor',
        existingVersions: ['4.4.0-rc.3'],
      }),
      expected('4.4.0-rc.0'),
    );
  });

  it('rejects an exact standard-version collision', () => {
    assert.throws(() =>
      release('4.3.0', {
        distTag: 'latest',
        bump: 'patch',
        existingVersions: ['4.3.1'],
      }),
    );
    assert.throws(() =>
      release('4.3.0-rc.2', {
        distTag: 'latest',
        bump: 'patch',
        existingVersions: ['4.3.0'],
      }),
    );
  });

  it('allows a standard version when only its prereleases already exist', () => {
    assert.deepEqual(
      release('4.3.0', {
        distTag: 'latest',
        bump: 'patch',
        existingVersions: ['4.3.1-rc.0', '4.3.1-rc.2'],
      }),
      expected('4.3.1', 'latest'),
    );
  });

  for (const bump of [undefined, '', 'none']) {
    it(`rejects an already published version when promoting an RC with bump=${String(bump)}`, () => {
      assert.throws(
        () =>
          release('4.3.1-rc.2', {
            distTag: 'latest',
            bump,
            existingVersions: ['4.3.1-rc.2', '4.3.1'],
          }),
        /Version 4\.3\.1 already exists/,
      );
    });
  }

  it('promotes an RC when only other prereleases and unrelated standard versions exist', () => {
    const existingVersions = Object.freeze([
      '4.3.0',
      '4.3.1-rc.0',
      '4.3.1-rc.2',
      '4.3.1-rc.99',
      '5.0.0',
    ]);
    assert.deepEqual(
      release('4.3.1-rc.2', {
        distTag: 'latest',
        bump: 'none',
        existingVersions,
      }),
      expected('4.3.1', 'latest'),
    );
  });

  it('rejects RC sequence overflow from an existing version', () => {
    assert.throws(() =>
      release('4.3.0', {
        existingVersions: [`4.3.0-rc.${Number.MAX_SAFE_INTEGER}`],
      }),
    );
  });
});

describe('release branch restrictions', () => {
  it('permits RC releases from a feature branch', () => {
    assert.deepEqual(
      release('4.3.0', { branch: 'codex/typescript-7.1' }),
      expected('4.3.0-rc.0'),
    );
  });

  it('rejects standard releases from a feature branch', () => {
    assert.throws(() =>
      release('4.3.0', {
        branch: 'codex/typescript-7.1',
        distTag: 'latest',
        bump: 'patch',
      }),
    );
  });

  it('rejects RC promotion to latest from a feature branch', () => {
    assert.throws(
      () =>
        release('5.0.0-rc.1', {
          branch: 'codex/typescript-7.1',
          distTag: 'latest',
          bump: 'none',
        }),
      /Only the default branch can publish standard releases/,
    );
  });

  it('allows RC promotion only from the actual default branch', () => {
    assert.deepEqual(
      release('5.0.0-rc.1', {
        branch: 'main',
        defaultBranch: 'main',
        distTag: 'latest',
        bump: 'none',
      }),
      expected('5.0.0', 'latest'),
    );
    assert.throws(() =>
      release('5.0.0-rc.1', {
        branch: 'master',
        defaultBranch: 'main',
        distTag: 'latest',
        bump: 'none',
      }),
    );
  });

  it('uses the actual default-branch name', () => {
    assert.deepEqual(
      release('4.3.0', {
        branch: 'main',
        defaultBranch: 'main',
        distTag: 'latest',
        bump: 'patch',
      }),
      expected('4.3.1', 'latest'),
    );
    assert.throws(() =>
      release('4.3.0', {
        branch: 'master',
        defaultBranch: 'main',
        distTag: 'latest',
        bump: 'patch',
      }),
    );
  });

  for (const distTag of ['rc', 'latest']) {
    it(`rejects a Git tag ref for a ${distTag} release`, () => {
      assert.throws(() =>
        release('4.3.0', { refType: 'tag', distTag, bump: 'patch' }),
      );
    });
  }

  it('rejects missing branch information', () => {
    assert.throws(() => release('4.3.0', { branch: '' }));
    assert.throws(() => release('4.3.0', { defaultBranch: '' }));
  });
});

describe('invalid release inputs', () => {
  for (const currentVersion of [
    '',
    'v4.3.0',
    '4.3',
    '04.3.0',
    '4.03.0',
    '4.3.00',
    '4.3.0-rc',
    '4.3.0-rc.-1',
    '4.3.0-rc.01',
    '4.3.0-rc.1.extra',
    '4.3.0-beta.1',
    '4.3.0+metadata',
  ]) {
    it(`rejects unsupported version ${JSON.stringify(currentVersion)}`, () => {
      assert.throws(() => release(currentVersion));
    });
  }

  for (const distTag of ['', 'next', 'beta', 'RC', 'latest --access public']) {
    it(`rejects unsupported dist-tag ${JSON.stringify(distTag)}`, () => {
      assert.throws(() => release('4.3.0', { distTag, bump: 'patch' }));
    });
  }

  for (const bump of ['prepatch', 'prerelease', 'Patch', '4.4.0']) {
    it(`rejects unsupported bump ${JSON.stringify(bump)}`, () => {
      assert.throws(() => release('4.3.0', { bump }));
    });
  }

  it('rejects unsafe numeric version components and increment overflow', () => {
    const max = Number.MAX_SAFE_INTEGER;
    assert.throws(() => release('9007199254740992.0.0'));
    assert.throws(() => release('4.3.0-rc.9007199254740992'));
    assert.throws(() => release(`${max}.0.0`, { bump: 'major' }));
    assert.throws(() => release(`4.${max}.0`, { bump: 'minor' }));
    assert.throws(() => release(`4.3.${max}`, { bump: 'patch' }));
    assert.throws(() => release(`4.3.0-rc.${max}`));
  });
});
