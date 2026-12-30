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
