import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/hunkbudget.mjs', import.meta.url));

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'hunkbudget-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(cwd, '.git', 'empty-global'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Tester', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Tester', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  for (const name of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE']) delete env[name];
  function run(command, args, expected = 0) {
    const r = spawnSync(command, args, { cwd, env, encoding: 'utf8', windowsHide: true });
    assert.ifError(r.error);
    assert.equal(r.status, expected, args.join(' ') + '\n' + r.stderr);
    return r;
  }
  const git = (...args) => run('git', args).stdout.trim();
  const ok = (...args) => run(process.execPath, [cli, ...args]);
  const fail = (...args) => run(process.execPath, [cli, ...args], 1);
  const list = (...args) => JSON.parse(ok('--list', ...args).stdout);
  const path = name => join(cwd, name);
  const write = (name, contents) => writeFileSync(path(name), contents);
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  return { git, ok, fail, list, path, write };
}

test('before the first commit includes staged files, ignores untracked files and filters .env', t => {
  const { git, ok, list, write } = fixture(t);
  write('имя файла.txt', 'hello world\n');
  write('.env.local', 'sensitive-value\n');
  git('add', '.');
  write('private.txt', 'private-value\n');
  const first = ok();
  assert.match(first.stdout, /имя файла\.txt/);
  assert.doesNotMatch(first.stdout, /sensitive-value|private-value/);
  assert.match(first.stderr, /Excluded 1/);
  const plan = list('--staged');
  assert.equal(plan.totalChunks, 1);
  assert.equal(plan.excluded[0].reason, 'sensitive-name');
  assert.doesNotMatch(JSON.stringify(plan), /hello world|sensitive-value/);
});

test('distinguishes the index, working tree and committed range, with path filtering', t => {
  const { git, ok, fail, write } = fixture(t);
  write('a', 'first\n');
  git('add', '.');
  git('commit', '-qm', 'initial');
  assert.match(ok().stderr, /No matching/);
  git('checkout', '-qb', 'feature');
  write('a', 'branch\n');
  git('commit', '-qam', 'change');
  write('a', 'index\n');
  write('b', 'another\n');
  git('add', '.');
  write('a', 'working\n');
  assert.match(ok('--base', 'main').stdout, /-first\n\+branch/);
  assert.match(ok('--staged').stdout, /-branch\n\+index/);
  assert.match(ok('--unstaged').stdout, /-index\n\+working/);
  const both = ok('--', 'a').stdout;
  assert.match(both, /-branch\n\+working/);
  assert.doesNotMatch(both, /another/);
  assert.match(fail('--base', 'missing-ref').stderr, /resolve to commits/);
});

test('reports rename, empty file, binary and non-UTF-8 text without emitting their content', t => {
  const { git, list, write } = fixture(t);
  write('before', 'rename me\n');
  git('add', '.');
  git('commit', '-qm', 'initial');
  git('mv', 'before', 'after');
  write('blob', Buffer.from([1, 0, 2, 3]));
  write('empty', '');
  write('invalid', Buffer.from([0xff, 0x61, 0x0a]));
  git('add', '.');
  const { pages, excluded } = list();
  const chunks = pages[0].chunks;
  assert.equal(chunks.find(c => c.path === 'after').oldPath, 'before');
  assert.equal(chunks.find(c => c.path === 'blob').kind, 'binary');
  assert.equal(chunks.find(c => c.path === 'empty').kind, 'metadata');
  assert.deepEqual(excluded, [{ path: 'invalid', reason: 'non-utf8' }]);
});

test('preflights all pages, preserves whole hunks and refuses to overwrite a directory', t => {
  const { git, ok, fail, list, write, path } = fixture(t);
  const lines = Array.from({ length: 15 }, (_, i) => String(i));
  write('a', lines.join('\n') + '\n');
  git('add', '.');
  git('commit', '-qm', 'initial');
  lines[0] = '🌳';
  lines[14] = '🌲';
  write('a', lines.join('\n') + '\n');
  const plan = list('-b', '1', '-U', '0');
  assert.equal(plan.oversized.length, 2);
  const small = fail('-b', '1', '-U', '0', '--pages', 'out');
  assert.match(small.stderr, /No pages written/);
  assert.equal(existsSync(path('out')), false);
  const args = ['-b', String(plan.minimumBytes), '-U', '0'];
  const preview = ok(...args);
  assert.match(preview.stderr, /Page 1\/2/);
  ok(...args, '--pages', 'out');
  const saved = JSON.parse(readFileSync(path('out/manifest.json'), 'utf8'));
  assert.deepEqual(saved, list(...args));
  assert.equal(saved.pages.length, 2);
  const output = saved.pages.map(page => {
    const contents = readFileSync(path('out/' + page.name));
    assert.equal(contents.length, page.bytes);
    return contents.toString();
  });
  assert.equal(output[0], preview.stdout);
  assert.match(output[1], /🌲/);
  const second = ok(...args, '--page', '2');
  assert.equal(second.stdout, output[1]);
  assert.match(second.stderr, /Page 2\/2/);
  assert.match(fail(...args, '--page', '3').stderr, /Page count: 2/);
  const stats = JSON.parse(ok(...args, '--stats').stdout);
  assert.equal(stats.pageCount, 2);
  assert.equal(stats.firstPage.chunks, 1);
  assert.equal(stats.firstPage.bytes, Buffer.byteLength(output[0]));
  assert.equal(stats.allPages.chunks, 2);
  assert.equal(stats.allPages.bytes, Buffer.byteLength(output.join('')));
  assert.equal(stats.allPages.savedBytes, stats.patchBytes - stats.allPages.bytes);
  assert.ok(stats.allPages.savedPercent < 0);
  fail(...args, '--pages', 'out');
  assert.equal(readFileSync(path('out/page-001.md'), 'utf8'), preview.stdout);
});

test('stats compare eligible patch bytes and never include paths, bodies or excluded savings', t => {
  const { git, ok, write } = fixture(t);
  write('a.txt', 'Привет 🌺\n');
  write('.env', 'sensitive-value\n');
  git('add', '.');
  const raw = git('diff', '--cached', '--no-color', '--', 'a.txt') + '\n';
  const text = ok('--stats', '--staged').stdout;
  assert.doesNotMatch(text, /sensitive-value|Привет|a\.txt|\.env/);
  const stats = JSON.parse(text);
  assert.equal(stats.excludedFiles, 1);
  assert.equal(stats.patchBytes, Buffer.byteLength(raw));
  assert.deepEqual(stats.firstPage, stats.allPages);
  const bytes = Buffer.byteLength(ok('--staged', '--', 'a.txt').stdout);
  assert.equal(stats.allPages.bytes, bytes);
  assert.equal(stats.allPages.savedPercent,
    Number((100 * (stats.patchBytes - bytes) / stats.patchBytes).toFixed(2)));
});

test('empty and blocked output never report a saving', t => {
  const { git, ok, write } = fixture(t);
  const empty = JSON.parse(ok('--stats').stdout);
  assert.equal(empty.patchBytes, 0);
  assert.equal(empty.allPages, null);
  write('short', 'a\n');
  write('long', 'b'.repeat(200) + '\n');
  git('add', '.');
  const blocked = JSON.parse(ok('--stats', '-b', '100').stdout);
  assert.equal(blocked.oversizedChunks, 1);
  assert.equal(blocked.pageCount, 0);
  assert.ok(blocked.minimumBytes > 100);
  assert.equal(blocked.firstPage, null);
  assert.equal(blocked.allPages, null);
});

test('keeps both patches when a file becomes a symlink in the index', t => {
  const { git, list, write } = fixture(t);
  write('item', 'text\n');
  git('add', '.');
  git('commit', '-qm', 'initial');
  write('target', 'other.txt');
  const oid = git('hash-object', '-w', 'target');
  git('update-index', '--cacheinfo', '120000,' + oid + ',item');
  const plan = list('--staged');
  assert.deepEqual(plan.pages[0].chunks.map(c => c.status), ['D', 'A']);
});

test('rejects conflicting modes and invalid limits', t => {
  const { fail } = fixture(t);
  for (const args of [['--staged', '--unstaged'], ['--list', '--pages', 'dir'], ['-b', '0'],
    ['-b', '2.5'], ['--context', '101'], ['--unknown'], ['--page', '0'],
    ['--page', '1', '--list'], ['--stats', '--pages', 'out'], ['--list', '--stats']]) {
    assert.match(fail(...args).stderr, /hunkbudget:/);
  }
});

test('compact defaults to zero context, supports explicit context and exact page measurements', t => {
  const { git, write, ok, fail, list, path } = fixture(t);
  write('file', 'start\nold\nmiddle\nmore\nagain\nold\nend\n');
  git('add', 'file');
  git('commit', '-qm', 'initial');
  write('file', 'start\nnew\nmiddle\nmore\nagain\nnew\nend\n');
  const result = ok('--compact');
  assert.equal(result.stdout, 'M file\n@-2 +2\n-old\n+new\n@-6 +6\n-old\n+new\n');
  assert.equal(result.stderr, '');
  assert.match(ok('-U', '1', '--compact').stdout, / start\n-old\n\+new\n middle\n/);
  const plan = list('--compact');
  const budget = String(plan.minimumBytes);
  const args = ['--compact', '-b', budget];
  const stats = JSON.parse(ok(...args, '--stats').stdout);
  assert.equal(stats.pageCount, 2);
  assert.equal(stats.allPages.chunks, 2);
  const pages = [ok(...args), ok(...args, '--page', '2')];
  assert.equal(stats.allPages.bytes, Buffer.byteLength(pages.map(p => p.stdout).join('')));
  ok(...args, '--pages', 'saved');
  for (const [i, p] of pages.entries()) {
    assert.equal(p.stderr, 'Page ' + (i + 1) + '/2\n');
    assert.equal(readFileSync(path('saved/page-00' + (i + 1) + '.txt'), 'utf8'), p.stdout);
  }
  assert.match(fail('--compact', '-b', String(plan.minimumBytes - 1), '--snapshot', 'bad').stderr,
    /too large/);
  assert.equal(existsSync(path('bad')), false);
});

test('snapshots recheck changed files, report absent paths and never suppress exclusions', t => {
  const { git, ok, write, list, path } = fixture(t);
  for (const name of ['a', 'b', 'c']) write(name, 'base\n');
  git('add', '.');
  git('commit', '-qm', 'initial');
  for (const name of ['a', 'b', 'c', '.env']) write(name, 'never-in-snapshot\n');
  git('add', '.env');
  const first = ok('--compact', '--snapshot', 'first.json');
  assert.match(first.stdout, /never-in-snapshot/);
  const saved = readFileSync(path('first.json'), 'utf8');
  assert.doesNotMatch(saved, /never-in-snapshot|base|\.env/);
  assert.equal(JSON.parse(saved).files.length, 3);
  const args = ['--compact', '--since', 'first.json'];
  const same = ok(...args);
  assert.equal(same.stdout, '');
  assert.match(same.stderr, /Unchanged patches: 3/);
  assert.match(same.stderr, /Excluded 1/);
  write('b', 'update\n');
  write('c', 'base\n');
  const next = ok(...args, '--snapshot', 'next.json');
  assert.equal(next.stdout, 'M b\n@-1 +1\n-base\n+update\n');
  assert.match(next.stderr, /No longer.*"c"/);
  assert.deepEqual(list(...args).delta, { absent: ['c'], unchangedFiles: 1 });
  const stats = JSON.parse(ok(...args, '--stats').stdout);
  assert.equal(stats.absentFiles, 1);
  assert.equal(stats.unchangedFiles, 1);
  assert.equal(stats.excludedFiles, 1);
  assert.equal(stats.totalChunks, 1);
  assert.equal(ok('--compact', '--since', 'next.json').stdout, '');
  assert.equal(readFileSync(path('first.json'), 'utf8'), saved);
});

test('snapshots do not overwrite files or allow a different review scope', t => {
  const { ok, git, write, fail } = fixture(t);
  write('a', 'v1\n');
  git('add', 'a');
  ok('--compact', '--snapshot', 'state');
  assert.match(fail('--compact', '--snapshot', 'state').stderr, /already exists/);
  assert.match(fail('--snapshot', 'state', '--pages', 'saved').stderr, /already exists/);
  for (const args of [[], ['--compact', '-U', '1'], ['--compact', '--staged'], ['--compact', '--', 'a']]) {
    assert.match(fail('--since', 'state', ...args).stderr, /scope differs/);
  }
  write('invalid', 'invalid content');
  assert.match(fail('--since', 'invalid').stderr, /Invalid HunkBudget snapshot/);
  assert.match(fail('--snapshot', 'state2', '--stats').stderr, /Use --snapshot/);
});
