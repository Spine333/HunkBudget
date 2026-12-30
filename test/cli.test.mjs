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
  fail(...args, '--pages', 'out');
  assert.equal(readFileSync(path('out/page-001.md'), 'utf8'), preview.stdout);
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
    ['-b', '2.5'], ['--context', '101'], ['--unknown']]) {
    assert.match(fail(...args).stderr, /hunkbudget:/);
  }
});
