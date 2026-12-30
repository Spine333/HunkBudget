#!/usr/bin/env node
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readChanges } from '../lib/git.mjs';
import { pack, summarize } from '../lib/pack.mjs';
import { reviewScope } from '../lib/snapshot.mjs';

const usage = `Usage: hunkbudget [options] [-- <git-pathspec>...]

Prepare review pages for Git changes. No network or model required.
Default: first page on stdout, summary on stderr. Untracked files are ignored.

Sources (choose one; default: staged + unstaged changes against HEAD):
  --staged        Index against HEAD
  --unstaged      Worktree against index
  --base REF      Commits since the merge base of REF and HEAD

Output:
  --compact       Group changes by file in plain text, omit unchanged lines by default
  -b, --bytes N   Maximum UTF-8 bytes per page (default: 12000)
  -U, --context N Unchanged lines per side (0–100, default: 3, compact: 0)
  --list          Print the JSON plan without diff bodies
  --stats         Compare eligible Git patch bytes with first and all pages (JSON)
  --page N        Print one page, starting at 1
  --pages DIR     Save every page and manifest.json in a new directory
  --snapshot FILE Save paths and fingerprints for the full scope in a new file
  --since FILE    Recheck only files whose Git patch changed since a snapshot
  -v, --version   Print version
  -h, --help      Show this help

Examples:
  hunkbudget --compact -- src/
  hunkbudget --compact --snapshot review.json
  hunkbudget --compact --since review.json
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
      context: { type: 'string', short: 'U' }, compact: { type: 'boolean' },
      base: { type: 'string' }, staged: { type: 'boolean' }, unstaged: { type: 'boolean' },
      pages: { type: 'string' }, list: { type: 'boolean' },
      stats: { type: 'boolean' }, page: { type: 'string' },
      snapshot: { type: 'string' }, since: { type: 'string' },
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
  if (['stats', 'list', 'page', 'pages'].filter(key => options[key] !== undefined).length > 1) {
    throw new Error('Choose only one output: --stats, --list, --page or --pages.');
  }
  if (options.pages !== undefined && !options.pages.trim()) throw new Error('Supply a directory for --pages.');
  const page = options.page === undefined ? 1 : number(options.page, '--page', 1, Number.MAX_SAFE_INTEGER);
  const budget = number(options.bytes, '--bytes', 1, Number.MAX_SAFE_INTEGER);
  options.context = number(options.context ?? (options.compact ? '0' : '3'), '--context', 0, 100);
  if (options.snapshot !== undefined &&
      (!options.snapshot.trim() || options.list || options.stats || page !== 1)) {
    throw new Error('Use --snapshot FILE with the first page or --pages DIR.');
  }
  if (options.snapshot && existsSync(options.snapshot)) {
    throw new Error('Snapshot already exists. Choose a new file.');
  }
  const useState = options.snapshot !== undefined || options.since !== undefined;
  const state = useState ? reviewScope(options, paths) : undefined;
  const changes = readChanges(options, paths);
  const result = pack(changes, budget, { compact: options.compact, state });
  if (options.stats) return process.stdout.write(JSON.stringify(summarize(result), null, 2) + '\n');
  const { manifest, render } = result;
  const { pages, totalChunks, excluded, oversized, minimumBytes } = manifest;
  const json = () => JSON.stringify(manifest, null, 2) + '\n';
  if (options.list) return process.stdout.write(json());
  if (excluded.length) console.error('Excluded ' + excluded.length + ' file(s). Run --list for reasons.');
  if (oversized.length) {
    throw new Error(oversized.length + ' chunk(s) too large. Use --bytes ' + minimumBytes +
      ' or higher, lower --context, or narrow the paths. No pages written.');
  }
  if (options.page !== undefined && page > pages.length) {
    throw new Error('Page ' + page + ' unavailable. Page count: ' + pages.length + '.');
  }
  if (manifest.delta && page === 1) {
    const { unchangedFiles, absent } = manifest.delta;
    console.error('Unchanged patches: ' + unchangedFiles);
    if (absent.length) {
      const names = JSON.stringify(absent);
      console.error('No longer in eligible diff: ' + (names.length <= 240 ? names :
        absent.length + ' paths. See delta.absent with --list.'));
    }
  }
  if (options.pages && totalChunks) save(options.pages, manifest, render, json);
  if (options.snapshot) {
    writeFileSync(options.snapshot, JSON.stringify(result.snapshot) + '\n', { flag: 'wx', mode: 0o600 });
    if (pages.length > 1) console.error('Read all ' + pages.length + ' pages before using --since.');
  }
  if (!totalChunks) return console.error(manifest.delta ? 'No new patches.' : 'No matching changes.');
  if (options.pages) {
    console.error('Saved ' + totalChunks + ' chunk(s) across ' + pages.length + ' page(s) and manifest.json.');
  } else {
    const current = pages[page - 1];
    process.stdout.write(render(page - 1));
    if (options.compact) {
      if (pages.length > 1) console.error('Page ' + page + '/' + pages.length);
      return;
    }
    console.error('Page ' + page + '/' + pages.length + ' | ' + current.chunks.length + '/' + totalChunks +
      ' chunks | ' + current.bytes + '/' + budget + ' bytes.' +
      (pages.length > 1 ? ' Use --page N to read a page or --pages DIR to save all pages.' : ''));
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
