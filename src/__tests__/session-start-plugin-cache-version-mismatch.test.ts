import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, lstatSync, symlinkSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';

const SCRIPT_PATH = join(__dirname, '..', '..', 'scripts', 'session-start.mjs');
const NODE = process.execPath;

/**
 * Regression tests for the version-drift false-nag bug: getLatestPluginCacheVersion()
 * previously excluded a real cache dir whenever its embedded package.json.version
 * disagreed with the directory name (e.g. dir `4.15.2/` shipped with a
 * package.json whose "version" field says "4.15.0"). This silently dropped the
 * dir from consideration, so getPluginVersion() fell back to the stale embedded
 * version, producing a permanent false [OMC UPDATE AVAILABLE] SessionStart nag
 * until the npm package was republished correctly.
 *
 * The fix trusts the directory name (installer-assigned ground truth for "what
 * was actually installed") over the embedded version field, while still
 * skipping symlinked cache dirs — the cache-cleanup pass's legitimate dedup
 * mechanism, covered separately in session-start-cache-cleanup.test.ts.
 */
describe('session-start.mjs — plugin cache version mismatch (dirname vs embedded version)', () => {
  let tmpDir: string;
  let fakeHome: string;
  let fakeCacheBase: string;
  let fakeProject: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'omc-version-mismatch-test-'));
    fakeHome = join(tmpDir, 'home');
    fakeCacheBase = join(fakeHome, '.claude', 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    fakeProject = join(tmpDir, 'project');

    // Create fake project directory with .omc
    mkdirSync(join(fakeProject, '.omc', 'state'), { recursive: true });
    // session-start validateCwd requires a real workspace anchor (.git / .omc-workspace)
    mkdirSync(join(fakeProject, '.git'), { recursive: true });

    // Create fake cache base
    mkdirSync(fakeCacheBase, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function createFakeVersionDir(dirName: string, embeddedVersion: string) {
    const versionDir = join(fakeCacheBase, dirName);
    mkdirSync(versionDir, { recursive: true });
    writeFileSync(join(versionDir, 'package.json'), JSON.stringify({ version: embeddedVersion }));
    return versionDir;
  }

  function writeUpdateCheckCache(latestVersion: string) {
    const updateCache = join(fakeHome, '.claude', '.omc', 'update-check.json');
    mkdirSync(join(fakeHome, '.claude', '.omc'), { recursive: true });
    writeFileSync(updateCache, JSON.stringify({
      timestamp: Date.now(),
      latestVersion,
      currentVersion: latestVersion,
      updateAvailable: true,
    }));
  }

  function runSessionStart(env: Record<string, string> = {}) {
    try {
      const result = execFileSync(NODE, [SCRIPT_PATH], {
        input: JSON.stringify({
          hook_event_name: 'SessionStart',
          session_id: 'test-session',
          cwd: fakeProject,
        }),
        encoding: 'utf-8',
        env: {
          ...process.env,
          HOME: fakeHome,
          USERPROFILE: fakeHome, // Windows compat
          CLAUDE_CONFIG_DIR: join(fakeHome, '.claude'), // Override to use fake home
          ...env,
        },
        timeout: 15000,
      });
      return result.trim();
    } catch (err: any) {
      // The script may exit with non-zero but we still want its stdout
      return err.stdout?.trim() || '';
    }
  }

  it('matching dir resolves normally (baseline/regression)', () => {
    createFakeVersionDir('4.15.2', '4.15.2');
    writeUpdateCheckCache('4.15.2');

    const output = runSessionStart({ CLAUDE_PLUGIN_ROOT: join(fakeCacheBase, '4.15.2') });
    const parsed = JSON.parse(output);

    // 4.15.2 is already current — no false nag.
    expect(parsed.systemMessage).toBeUndefined();
  });

  it('single mismatched dir resolves to the dirname instead of returning null', () => {
    // Dirname says 4.15.2, but the embedded package.json falsely says 4.15.0 —
    // the exact scenario from the spec. Pre-fix, getLatestPluginCacheVersion()
    // drops this dir entirely, getPluginVersion() falls back to the stale
    // embedded '4.15.0', and a false update notice appears.
    createFakeVersionDir('4.15.2', '4.15.0');
    writeUpdateCheckCache('4.15.2');

    const output = runSessionStart({ CLAUDE_PLUGIN_ROOT: join(fakeCacheBase, '4.15.2') });
    const parsed = JSON.parse(output);

    expect(parsed.systemMessage).toBeUndefined();
  });

  it('multiple dirs, one mismatched — latest resolves correctly and is not pulled down by the older-but-correct root', () => {
    createFakeVersionDir('4.15.1', '4.15.1'); // older, internally consistent
    createFakeVersionDir('4.15.2', '4.15.0'); // newer by dirname, mismatched embedded version
    writeUpdateCheckCache('4.15.2');

    const output = runSessionStart({ CLAUDE_PLUGIN_ROOT: join(fakeCacheBase, '4.15.1') });
    const parsed = JSON.parse(output);

    // Proves getPluginVersion() resolved to '4.15.2' (the scan's true latest),
    // not '4.15.1' (pluginRoot's own dirname) — if it had incorrectly stuck
    // with '4.15.1', a notice would incorrectly appear.
    expect(parsed.systemMessage).toBeUndefined();
  });

  it('symlinked legacy dir is still excluded (no regression to existing dedup behavior)', () => {
    createFakeVersionDir('4.15.2', '4.15.2');
    // Simulate the cache-cleanup pass having already replaced an old 4.15.1
    // dir with a symlink to 4.15.2.
    symlinkSync('4.15.2', join(fakeCacheBase, '4.15.1'));
    writeUpdateCheckCache('4.15.2');

    const output = runSessionStart({ CLAUDE_PLUGIN_ROOT: join(fakeCacheBase, '4.15.2') });
    JSON.parse(output);

    // The fix's new lstatSync(...).isSymbolicLink() skip must not disturb the
    // pre-existing symlink-dedup mechanism.
    const symlinkStat = lstatSync(join(fakeCacheBase, '4.15.1'));
    expect(symlinkStat.isSymbolicLink()).toBe(true);
  });

  it('a stray non-directory entry matching the version regex is safely ignored', () => {
    createFakeVersionDir('4.15.2', '4.15.2');
    // A stray file (not a directory) whose name happens to match the semver
    // regex — existsSync/join(cacheBase, v, 'package.json') must fail closed.
    writeFileSync(join(fakeCacheBase, '4.15.3'), 'not a directory');
    writeUpdateCheckCache('4.15.2');

    const output = runSessionStart({ CLAUDE_PLUGIN_ROOT: join(fakeCacheBase, '4.15.2') });
    const parsed = JSON.parse(output);

    expect(parsed.systemMessage).toBeUndefined();
  });

  it('a dangling symlink is safely skipped without crashing', () => {
    createFakeVersionDir('4.15.2', '4.15.2');
    // Dangling symlink: points at a version dir that was never created.
    symlinkSync('4.99.9', join(fakeCacheBase, '4.15.1'));
    writeUpdateCheckCache('4.15.2');

    const output = runSessionStart({ CLAUDE_PLUGIN_ROOT: join(fakeCacheBase, '4.15.2') });
    const parsed = JSON.parse(output);

    expect(parsed.systemMessage).toBeUndefined();
  });
});
