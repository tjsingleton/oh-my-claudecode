import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const GUARD_SCRIPT = join(__dirname, '..', '..', 'scripts', 'ci', 'check-release-tag-version.sh');

/**
 * Tests for the release-integrity guard: scripts/ci/check-release-tag-version.sh.
 *
 * This guard is called from both package.json's `prepublishOnly` (runs only on
 * `npm publish`, not `npm pack`) and .github/workflows/release.yml's
 * "Verify tag matches package.json version" step, to make sure a mismatched
 * tarball (package.json.version disagreeing with the git tag it's published
 * under) can never ship again.
 *
 * The guard derives the tag from the current commit via
 * `git describe --tags --exact-match --match 'v*'` rather than trusting an env
 * var, so the exact same script works locally (a maintainer running
 * `npm publish`) and in CI (release.yml, triggered by a tag push) — these
 * tests exercise that git-based derivation directly against fake repos.
 */
describe('scripts/ci/check-release-tag-version.sh', () => {
  let repoDir: string | undefined;

  afterEach(() => {
    if (repoDir) {
      rmSync(repoDir, { recursive: true, force: true });
      repoDir = undefined;
    }
  });

  function initFakeRepo(version: string, tag?: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'omc-release-guard-'));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version }));
    execFileSync('git', ['add', 'package.json'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
    if (tag) {
      execFileSync('git', ['tag', tag], { cwd: dir });
    }
    return dir;
  }

  function runGuard(cwd: string): { status: number; stdout: string; stderr: string } {
    try {
      const stdout = execFileSync('bash', [GUARD_SCRIPT], { cwd, encoding: 'utf-8' });
      return { status: 0, stdout, stderr: '' };
    } catch (err: any) {
      return {
        status: typeof err.status === 'number' ? err.status : 1,
        stdout: err.stdout?.toString() || '',
        stderr: err.stderr?.toString() || '',
      };
    }
  }

  it('exits 0 when the tag matches package.json.version', () => {
    repoDir = initFakeRepo('1.2.3', 'v1.2.3');

    const result = runGuard(repoDir);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('1.2.3');
  });

  it('exits non-zero and mentions both versions when the tag does not match package.json.version', () => {
    repoDir = initFakeRepo('1.2.4', 'v1.2.3');

    const result = runGuard(repoDir);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('1.2.3');
    expect(result.stderr).toContain('1.2.4');
  });

  it('strips the "v" tag prefix correctly (v0.0.1 -> 0.0.1) and does not double-strip', () => {
    repoDir = initFakeRepo('0.0.1', 'v0.0.1');

    const result = runGuard(repoDir);

    expect(result.status).toBe(0);
    // Regression guard for the `${TAG#v}` bash parameter-expansion idiom: the
    // reported tag version must be "0.0.1", not "v0.0.1" or ".0.1".
    expect(result.stdout).toContain('v0.0.1 matches package.json version 0.0.1');
  });

  it('exits non-zero when the current commit has no exact tag match', () => {
    repoDir = initFakeRepo('1.2.3'); // no tag created

    const result = runGuard(repoDir);

    expect(result.status).not.toBe(0);
    expect(result.stderr.toLowerCase()).toContain('no exact tag match');
  });
});
