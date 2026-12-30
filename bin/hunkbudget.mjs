#!/usr/bin/env node
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readChanges } from '../lib/git.mjs';
import { pack } from '../lib/pack.mjs';

const usage = `Usage: hunkbudget [options] [-- <git-pathspec>...]

Prepare Markdown pages for reviewing Git changes. No network or model required.
Default: first page on stdout, summary on stderr. Untracked files are ignored.

Sources (choose one; default: staged + unstaged changes against HEAD):
  --staged        Index against HEAD
  --unstaged      Worktree against index
  --base REF      Commits since the merge base of REF and HEAD

Output:
  -b, --bytes N   Maximum UTF-8 bytes per Markdown page (default: 12000)
  -U, --context N Unchanged lines around each hunk (0–100, default: 3)
  --list          Print the JSON plan without diff bodies
  --pages DIR     Save every page and manifest.json in a new directory
  -v, --version   Print version
  -h, --help      Show this help

Examples:
  hunkbudget --staged --list
  hunkbudget --base main -b 8000 --pages .review
  hunkbudget -U 1 -- src/ test/

Review both added and deleted lines before sharing. File filters can't detect every secret.`;

function number(value, option, min, max) {
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(option + ' must be an integer between ' + min + ' and ' + max + '.');
  }
  return n;
}

function save(directory, manifest, render, json) {
  const dir = resolve(directory);
  // A fresh directory prevents both overwrites and stale pages from previous runs.
  mkdirSync(dir, { mode: 0o700 });
  const write = (name, body) => writeFileSync(join(dir, name), body, { flag: 'wx', mode: 0o600 });
  manifest.pages.forEach((page, i) => write(page.name, render(i)));
  write('manifest.json', json());
}

function main() {
  const args = process.argv.slice(2);
  const divider = args.indexOf('--');
  const paths = divider === -1 ? [] : args.splice(divider).slice(1);
  const { values: options } = parseArgs({
    args, allowPositionals: false,
    options: {
      bytes: { type: 'string', short: 'b', default: '12000' },
      context: { type: 'string', short: 'U', default: '3' },
      base: { type: 'string' }, staged: { type: 'boolean' }, unstaged: { type: 'boolean' },
      pages: { type: 'string' }, list: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' }
    }
  });
  if (options.help) return console.log(usage);
  if (options.version) {
    return console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  }
  if ([options.staged, options.unstaged, options.base !== undefined].filter(Boolean).length > 1) {
    throw new Error('Choose only one source: --staged, --unstaged or --base.');
  }
  if (options.pages !== undefined && (options.list || !options.pages.trim())) {
    throw new Error('Supply a new directory for --pages and use --list separately.');
  }
  const budget = number(options.bytes, '--bytes', 1, Number.MAX_SAFE_INTEGER);
  options.context = number(options.context, '--context', 0, 100);
  const changes = readChanges(options, paths);
  const { manifest, render } = pack(changes, budget);
  const { pages, totalChunks, excluded, oversized, minimumBytes } = manifest;
  const json = () => JSON.stringify(manifest, null, 2) + '\n';
  if (options.list) return process.stdout.write(json());
  if (excluded.length) console.error('Excluded ' + excluded.length + ' file(s). Run --list for reasons.');
  if (oversized.length) {
    throw new Error(oversized.length + ' chunk(s) too large. Use --bytes ' + minimumBytes +
      ' or higher, lower --context, or narrow the paths. No pages written.');
  }
  if (!totalChunks) return console.error('No matching changes.');
  if (options.pages) {
    save(options.pages, manifest, render, json);
    console.error('Saved ' + totalChunks + ' chunk(s) across ' + pages.length + ' page(s) and manifest.json.');
  } else {
    process.stdout.write(render(0));
    console.error('Page 1/' + pages.length + ' | ' + pages[0].chunks.length + '/' + totalChunks +
      ' chunks | ' + pages[0].bytes + '/' + budget + ' bytes.' +
      (pages.length > 1 ? ' Use --pages DIR to save all pages.' : ''));
  }
}

process.stdout.on('error', error => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

try {
  main();
} catch (error) {
  console.error('hunkbudget: ' + stripVTControlCharacters(error.message));
  process.exitCode = 1;
}
