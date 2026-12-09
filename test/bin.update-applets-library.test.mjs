import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const APPLETS_DIR = resolve(import.meta.dirname, '..');
const SCRIPT = 'bin/update-applets-library.sh';
const WORKFLOW = '.github/workflows/deploy.yml';

// Local file:// submodules are blocked by default since git 2.38.
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'protocol.file.allow',
  GIT_CONFIG_VALUE_0: 'always',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

const hasTool = (tool) => spawnSync('sh', ['-c', `command -v ${tool}`]).status === 0;
const missingTools = ['git', 'yq', 'xxd', 'sqlite3'].filter((tool) => !hasTool(tool));

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();

const pinnedSha = (root) => readFileSync(join(root, WORKFLOW), 'utf8').match(/TRONBYT_APPS_SHA:\s*([0-9a-f]{40})/)?.[1];

describe('bin/update-applets-library.sh', () => {
  it('pins TRONBYT_APPS_SHA in deploy.yml to the vendor/tronbyt submodule commit', () => {
    const status = git(APPLETS_DIR, 'submodule', 'status', '--', 'vendor/tronbyt');
    // Optional leading ' ', '-', '+' or 'U', then the SHA.
    const submoduleSha = status.match(/[0-9a-f]{40}/)?.[0];
    expect(pinnedSha(APPLETS_DIR)).toBe(submoduleSha);
  });

  it.each([
    [['--sha', 'not-a-sha'], '--sha must be a 7-40 character hex commit SHA'],
    [['--sha'], '--sha requires a value'],
    [['--bogus'], 'unknown argument: --bogus'],
  ])('rejects invalid arguments %j', (args, message) => {
    const result = spawnSync('bash', [join(APPLETS_DIR, SCRIPT), ...args], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });

  describe.skipIf(missingTools.length > 0)('against a fixture submodule', () => {
    let tmp;
    let root;
    let firstSha;
    let latestSha;

    const run = (...args) =>
      spawnSync('bash', [join(root, SCRIPT), ...args], { cwd: root, env: GIT_ENV, encoding: 'utf8' });

    beforeEach(() => {
      tmp = mkdtempSync(join(tmpdir(), 'update-applets-'));

      // Upstream applets repo with two commits; neither touches apps/, so the
      // script stops before writing a migration.
      const upstream = join(tmp, 'upstream');
      mkdirSync(upstream);
      git(upstream, 'init', '--quiet', '--initial-branch=main');
      writeFileSync(join(upstream, 'README.md'), 'one\n');
      git(upstream, 'add', '.');
      git(upstream, 'commit', '--quiet', '-m', 'one');
      firstSha = git(upstream, 'rev-parse', 'HEAD');
      writeFileSync(join(upstream, 'README.md'), 'two\n');
      git(upstream, 'commit', '--quiet', '-am', 'two');
      latestSha = git(upstream, 'rev-parse', 'HEAD');

      // Parent "applets" repo with the submodule pinned to the first commit.
      root = join(tmp, 'applets');
      mkdirSync(join(root, 'bin'), { recursive: true });
      mkdirSync(join(root, '.github/workflows'), { recursive: true });
      cpSync(join(APPLETS_DIR, SCRIPT), join(root, SCRIPT));
      writeFileSync(join(root, WORKFLOW), `jobs:\n  render-webp:\n    env:\n      TRONBYT_APPS_SHA: ${'0'.repeat(40)}\n`);
      git(root, 'init', '--quiet', '--initial-branch=main');
      git(root, 'submodule', '--quiet', 'add', `file://${upstream}`, 'vendor/tronbyt');
      git(join(root, 'vendor/tronbyt'), 'checkout', '--quiet', '--detach', firstSha);
    });

    afterEach(() => {
      rmSync(tmp, { recursive: true, force: true });
    });

    it('updates the submodule and deploy.yml to the latest upstream commit', () => {
      const result = run();
      expect(result.status, result.stderr).toBe(0);
      expect(git(join(root, 'vendor/tronbyt'), 'rev-parse', 'HEAD')).toBe(latestSha);
      expect(pinnedSha(root)).toBe(latestSha);
    });

    it('updates the submodule and deploy.yml to the commit given with --sha', () => {
      git(join(root, 'vendor/tronbyt'), 'checkout', '--quiet', '--detach', latestSha);

      const result = run('--sha', firstSha.slice(0, 12));
      expect(result.status, result.stderr).toBe(0);
      expect(git(join(root, 'vendor/tronbyt'), 'rev-parse', 'HEAD')).toBe(firstSha);
      expect(pinnedSha(root)).toBe(firstSha);
    });

    it('fails without touching deploy.yml when the --sha commit does not exist', () => {
      const result = run('--sha', 'deadbeefdeadbeef');
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('commit deadbeefdeadbeef not found');
      expect(pinnedSha(root)).toBe('0'.repeat(40));
    });
  });
});
