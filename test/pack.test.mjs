import test from 'node:test';
import assert from 'node:assert/strict';
import { pack } from '../lib/pack.mjs';
import { parseDiff } from '../lib/git.mjs';

function file(path, ...lines) {
  const patch = lines.map((text, i) =>
    '@@ -' + (i * 8 + 1) + ' +' + (i * 8 + 1) + ' @@\n-old\n+' + text + '\n').join('');
  return { path, status: 'M', patch };
}

test('counts UTF-8 bytes, headings, fences and trailing newlines at the exact limit', () => {
  const files = [file('пример.md', '🌿 café ' + String.fromCharCode(96).repeat(5))];
  const bytes = pack(files, 1).manifest.minimumBytes;
  const { manifest, render } = pack(files, bytes);
  assert.equal(Buffer.byteLength(render(0)), bytes);
  assert.equal(manifest.pages[0].bytes, bytes);
  assert.ok(render(0).includes(String.fromCharCode(96).repeat(6) + 'diff\n'));
  const small = pack(files, bytes - 1).manifest;
  assert.equal(small.pages.length, 0);
  assert.equal(small.oversized[0].requiredBytes, bytes);
});

test('takes one hunk per file per round and preserves line numbers', () => {
  const { manifest } = pack([file('a', '1', '2', '3'), file('b', '4'), file('c', '5', '6')], 8000);
  const chunks = manifest.pages[0].chunks;
  assert.deepEqual(chunks.map(c => c.path + c.part), ['a1', 'b1', 'c1', 'a2', 'c2', 'a3']);
  assert.equal(chunks[3].newLine, 9);
  assert.equal(chunks[5].oldLine, 17);
});

test('assigns every chunk once across multi-digit page numbers', () => {
  const files = Array.from({ length: 14 }, (_, i) => file('f' + i, 'αβ'));
  const budget = pack(files, 1).manifest.minimumBytes;
  const { manifest, render } = pack(files, budget);
  assert.equal(manifest.pages.length, 14);
  for (const [i, page] of manifest.pages.entries()) {
    assert.equal(page.bytes, Buffer.byteLength(render(i)));
    assert.ok(page.bytes <= budget);
    assert.deepEqual(page.chunks.map(c => c.path), [files[i].path]);
  }
  assert.equal(manifest.pages[9].name, 'page-010.md');
});

test('compact keeps file order, charges each UTF-8 label once per page and repeats it across pages', () => {
  const files = [file('я', 'β', 'γ', 'δ'), file('b', 'ζ')];
  const compact = { compact: true };
  const one = pack(files, 500, compact);
  assert.equal(one.render(0), 'M я\n@-1 +1\n-old\n+β\n@-9 +9\n-old\n+γ\n@-17 +17\n-old\n+δ\nM b\n@-1 +1\n-old\n+ζ\n');
  const budget = one.manifest.minimumBytes;
  const split = pack(files, budget, compact);
  assert.equal(split.manifest.pages.length, 4);
  for (const [i, page] of split.manifest.pages.entries()) {
    assert.equal(page.bytes, Buffer.byteLength(split.render(i)));
    assert.ok(page.bytes <= budget);
    assert.ok(split.render(i).startsWith('M ' + page.chunks[0].path + '\n'));
    assert.equal(page.name, 'page-00' + (i + 1) + '.txt');
  }
  assert.equal(pack(files, budget - 1, compact).manifest.oversized.length, 1);
  const exact = Buffer.byteLength(one.render(0));
  assert.equal(pack(files, exact, compact).manifest.pages.length, 1);
  assert.equal(pack(files, exact - 1, compact).manifest.pages.length, 2);
});

test('compact runs preserve signs, blank lines, file-like text, CR, Unicode and EOF markers', () => {
  const raw = ['-old', '++', '', ' x  ', '@-2 +3', 'M file', 'a\u2028+b', '🌻\r'];
  for (const sign of ['+', '-']) {
    const header = sign === '+' ? '@@ -0,0 +1,8 @@' : '@@ -1,8 +0,0 @@';
    const pos = sign === '+' ? '@-0 +1' : '@-1 +0';
    const lines = raw.map(s => sign + s + '\n').join('');
    const changed = { ...file('x'), patch: header + ' function example\n' + lines };
    const render = () => pack([changed], 1000, { compact: true }).render(0);
    assert.equal(render(), 'M x\n' + pos + ' | ' + sign + '8 lines\n' + raw.join('\n') + '\n');
    changed.patch += '\\ No newline at end of file\n';
    assert.equal(render(), 'M x\n' + pos + '\n' + lines + '\\ No newline at end of file\n');
  }
});

test('compact metadata includes unusual modes, renames, binary files and secret exclusions', () => {
  const files = [
    { path: 'new', oldPath: 'old', status: 'R', before: '100644', after: '100755', patch: '' },
    { path: 'link', status: 'A', before: '000000', after: '120000', patch: '@@ -0,0 +1 @@\n+dest\n' },
    { path: 'pic', status: 'D', patch: 'Binary files a/pic and /dev/null differ\n' },
    { ...file('safe', 'secret'), oldPath: '.env', status: 'R' }
  ];
  const { manifest, render } = pack(files, 500, { compact: true });
  assert.equal(manifest.excluded.length, 1);
  assert.equal(render(0), 'R old → new (mode 100644 → 100755)\nMetadata change or empty file.\n' +
    'A link (mode 120000)\n@-0 +1\n+dest\nD pic\nBinary change (content omitted).\n');
});

test('filters sensitive names on both sides of a rename and refuses control characters', () => {
  const files = [file('d/.env.prod', 'x'), file('TEST.PEM', 'x'),
    { ...file('safe', 'x'), oldPath: '.npmrc', status: 'R' },
    file('a\nb', 'x'), file('test', '\x1b[31m'), { path: 'data', patch: null }];
  const { manifest } = pack(files, 500);
  assert.deepEqual(manifest.excluded.map(e => e.reason), [
    'sensitive-name', 'sensitive-name', 'sensitive-name', 'unusual-path', 'control-character', 'non-utf8'
  ]);
  assert.equal(manifest.totalChunks, 0);
});

test('Git raw records keep Unicode paths and diff-like lines in their own hunk', () => {
  const raw = Buffer.from(':100644 100644 123 abc R083\0before → 1\0после a\0\0' +
    'diff --git a/x b/y\n@@ -1 +1 @@\n-diff --git a/a b/a\n+@@ -9 +9 @@\n');
  const [entry] = parseDiff(raw);
  assert.equal(entry.oldPath, 'before → 1');
  assert.equal(entry.path, 'после a');
  assert.equal(pack([entry], 500).manifest.totalChunks, 1);
  assert.equal(pack([file('a', 'text\u2028@@ -3 +3 @@')], 500).manifest.totalChunks, 1);
  assert.throws(() => parseDiff(Buffer.from(':100644 100644 123 abc M\0a\0\0no header')), /do not match/);
  assert.throws(() => parseDiff(Buffer.from(':000000 000000 000 000 U\0a\0\0')), /conflicts/);
});
