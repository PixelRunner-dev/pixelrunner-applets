import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const missingTools = ['git', 'yq', 'sqlite3'].filter((tool) => !hasTool(tool));

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();

const pinnedSha = (root) => readFileSync(join(root, WORKFLOW), 'utf8').match(/TRONBYT_APPS_SHA:\s*([0-9a-f]{40})/)?.[1];

const CONTROLLER_MIGRATION = `CREATE TABLE applets (
  id integer PRIMARY KEY AUTOINCREMENT NOT NULL, name text NOT NULL, summary text NOT NULL, desc text,
  author text NOT NULL, is_official_applet integer DEFAULT false, is_disabled integer DEFAULT false NOT NULL,
  file_name text NOT NULL, package_name text NOT NULL UNIQUE
);
--> statement-breakpoint
CREATE TABLE installed_applets (id integer PRIMARY KEY, applet_id integer NOT NULL REFERENCES applets(id));
--> statement-breakpoint
CREATE TABLE applet_categories (id integer PRIMARY KEY, applet text NOT NULL REFERENCES applets(package_name));
--> statement-breakpoint
INSERT INTO applets (name, summary, desc, author, file_name, package_name)
VALUES ('Clock', 'Sum', 'Desc', 'Me', 'clock.star', 'clock'), ('Gone', 'Sum', 'Desc', 'Me', 'gone.star', 'gone');
`;

// Stands in for `drizzle-kit generate --custom --name=<name>`, which writes no trailing newline.
const FAKE_DB_GENERATE = `import { readdirSync, writeFileSync } from 'node:fs';
const dir = 'src/lib/db/migrations';
const name = process.argv.find((arg) => arg.startsWith('--name=')).slice(7);
const seq = String(readdirSync(dir).length).padStart(4, '0');
writeFileSync(dir + '/' + seq + '_' + name + '.sql', '-- Custom SQL migration file, put your code below! --');
`;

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

  describe.skipIf(missingTools.length > 0)('against a fixture submodule', { timeout: 30_000 }, () => {
    let tmp;
    let root;
    let firstSha;
    let latestSha;
    let upstream;
    let migrationsDir;

    const writeApplet = (dir, manifest = {}, star = `${dir}.star`) => {
      mkdirSync(join(upstream, 'apps', dir), { recursive: true });
      const fields = { name: 'Clock', summary: 'Sum', desc: 'Desc', author: 'Me', ...manifest };
      // JSON is valid YAML.
      writeFileSync(join(upstream, 'apps', dir, 'manifest.yaml'), `---\n${JSON.stringify(fields)}\n`);
      writeFileSync(join(upstream, 'apps', dir, star), '');
    };

    const commitUpstream = () => {
      git(upstream, 'add', '--all');
      git(upstream, 'commit', '--quiet', '-m', 'update');
      return git(upstream, 'rev-parse', 'HEAD');
    };

    const migrations = () => readdirSync(migrationsDir).sort();

    // Applies all migrations like a device does, with one installed applet per name given.
    const query = (sql, installed = []) => {
      const install = installed.map((name) => `
        INSERT INTO installed_applets (applet_id) SELECT id FROM applets WHERE package_name = '${name}';
        INSERT INTO applet_categories (applet) VALUES ('${name}');`);
      const [first, ...rest] = migrations().map((file) => readFileSync(join(migrationsDir, file), 'utf8'));
      return execFileSync('sqlite3', ['-bail', ':memory:'], {
        input: ['PRAGMA foreign_keys = ON;', first, ...install, ...rest, sql].join('\n'),
        encoding: 'utf8',
      }).trim();
    };

    const runOk = (...args) => {
      const result = run(...args);
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    };

    const run = (...args) =>
      spawnSync('bash', [join(root, SCRIPT), ...args], { cwd: root, env: GIT_ENV, encoding: 'utf8' });

    beforeEach(() => {
      tmp = mkdtempSync(join(tmpdir(), 'update-applets-'));

      // Upstream applets repo with two commits; neither changes an applet.
      upstream = join(tmp, 'upstream');
      mkdirSync(upstream);
      git(upstream, 'init', '--quiet', '--initial-branch=main');
      writeFileSync(join(upstream, 'README.md'), 'one\n');
      writeApplet('clock');
      writeApplet('gone', { name: 'Gone' });
      git(upstream, 'add', '.');
      git(upstream, 'commit', '--quiet', '-m', 'one');
      firstSha = git(upstream, 'rev-parse', 'HEAD');
      writeFileSync(join(upstream, 'README.md'), 'two\n');
      git(upstream, 'commit', '--quiet', '-am', 'two');
      latestSha = git(upstream, 'rev-parse', 'HEAD');

      // Sibling controller with the applets table as the migrations leave it.
      migrationsDir = join(tmp, 'controller/src/lib/db/migrations');
      mkdirSync(migrationsDir, { recursive: true });
      writeFileSync(join(migrationsDir, '0000_initial.sql'), CONTROLLER_MIGRATION);
      writeFileSync(join(tmp, 'controller/generate.mjs'), FAKE_DB_GENERATE);
      writeFileSync(
        join(tmp, 'controller/package.json'),
        JSON.stringify({ scripts: { 'db:generate': 'node generate.mjs' } }),
      );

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

    it('writes no migration when no applet changed', () => {
      expect(runOk()).toContain('already up to date');
      expect(migrations()).toEqual(['0000_initial.sql']);
    });

    it('disables a broken applet, enables it once fixed, and deletes it once removed', () => {
      const state = "SELECT is_disabled FROM applets WHERE package_name = 'clock';";

      writeApplet('clock', { broken: true, brokenReason: 'API gone' });
      commitUpstream();
      runOk();
      expect(query(state)).toBe('1');

      // Still broken: nothing new to write.
      const count = migrations().length;
      runOk();
      expect(migrations()).toHaveLength(count);

      writeApplet('clock', { broken: false });
      commitUpstream();
      runOk();
      expect(query(state)).toBe('0');

      rmSync(join(upstream, 'apps/clock'), { recursive: true });
      commitUpstream();
      runOk();
      expect(query(state)).toBe('');
    });

    it('deletes an applet that an earlier submodule bump already removed, also when installed', () => {
      rmSync(join(upstream, 'apps/gone'), { recursive: true });
      const sha = commitUpstream();
      git(join(root, 'vendor/tronbyt'), 'fetch', '--quiet', 'origin');
      git(join(root, 'vendor/tronbyt'), 'checkout', '--quiet', '--detach', sha);

      expect(runOk()).toContain('deleted: gone');
      expect(
        query(
          `SELECT group_concat(package_name) FROM applets;
           SELECT count(*) FROM installed_applets; SELECT count(*) FROM applet_categories;`,
          ['clock', 'gone'],
        ),
      ).toBe('clock\n1\n1');
    });

    it('adds and updates applets, matched on packageName and with a real .star file', () => {
      writeApplet('clock', { summary: `It's "new"; DROP\nTABLE` });
      writeApplet('split_flap', { name: 'Flap', packageName: 'splitflap', fileName: 'missing.star', broken: true });
      commitUpstream();
      runOk();
      expect(query("SELECT summary FROM applets WHERE package_name = 'clock';")).toBe(`It's "new"; DROP\nTABLE`);
      expect(query("SELECT name, file_name, is_disabled FROM applets WHERE package_name = 'splitflap';")).toBe(
        'Flap|split_flap.star|1',
      );
    });

    it('refuses an upstream without applets instead of deleting the library', () => {
      rmSync(join(upstream, 'apps'), { recursive: true });
      commitUpstream();
      const result = run();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('no applet manifests found');
      expect(migrations()).toEqual(['0000_initial.sql']);
    });

    it('fails without touching deploy.yml when the --sha commit does not exist', () => {
      const result = run('--sha', 'deadbeefdeadbeef');
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('commit deadbeefdeadbeef not found');
      expect(pinnedSha(root)).toBe('0'.repeat(40));
    });
  });
});
