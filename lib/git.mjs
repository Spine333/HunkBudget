import { spawnSync } from 'node:child_process';
import { isUtf8 } from 'node:buffer';

function git(args, optional = false) {
  const result = spawnSync('git', args, {
    input: Buffer.alloc(0),
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' }
  });
  if (result.error?.code === 'ENOENT') throw new Error('Install Git and put it on PATH.');
  if (result.error?.code === 'ENOBUFS') throw new Error('Diff exceeds 64 MiB. Limit it with -- path/to/file.');
  if (result.error) throw result.error;
  if (result.status === 0) return result.stdout;
  if (optional && result.status === 1) return null;
  throw new Error(result.stderr.toString().trim() || 'Git failed to read the requested changes.');
}

function revision(name) {
  return git(['rev-parse', '--verify', '--quiet', '--end-of-options', name + '^{commit}'], true)
    ?.toString().trim();
}

function revisions(options) {
  if (options.staged) return ['--cached'];
  if (options.unstaged) return [];
  const head = revision('HEAD');
  if (options.base !== undefined) {
    const base = revision(options.base);
    if (!base || !head) throw new Error('Check --base and HEAD. Both must resolve to commits.');
    return [base + '...' + head];
  }
  // Git recognizes the empty tree even in a repository with no commits.
  return [head || git(['hash-object', '-t', 'tree', '--stdin']).toString().trim()];
}

export function readChanges(options, paths) {
  const raw = git(['-c', 'core.quotePath=false', '-c', 'diff.suppressBlankEmpty=false',
    'diff', '--raw', '-z', '--patch', '--no-color', '--no-ext-diff', '--no-textconv',
    '--no-relative', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/',
    '--output-indicator-new=+', '--output-indicator-old=-', '--output-indicator-context= ',
    '--submodule=short', '--ignore-submodules=none', '--unified=' + options.context,
    ...revisions(options), '--', ...paths
  ]);
  return parseDiff(raw);
}

// Keep names out of the patch parser. Raw -z names are unquoted and may
// contain whitespace, Unicode, or even an arrow that looks like a rename.
export function parseDiff(raw) {
  if (!raw.length) return [];
  const end = raw.indexOf('\0\0');
  if (end < 0 || !isUtf8(raw.subarray(0, end))) {
    throw new Error('Expected Git raw records with UTF-8 paths. Check for merge conflicts.');
  }
  const fields = raw.subarray(0, end).toString().split('\0');
  const records = [];
  for (let i = 0; i < fields.length;) {
    const match = /^:(\d+) (\d+) \w+ \w+ ([A-Z])\d*$/.exec(fields[i++]);
    if (!match || match[3] === 'U') throw new Error('Resolve merge conflicts before collecting a review.');
    const [, before, after, status] = match;
    const oldPath = /[RC]/.test(status) ? fields[i++] : undefined;
    const path = fields[i++];
    if (!path) throw new Error('Incomplete path in Git raw output.');
    // A type change (e.g. a file becoming a symlink) has one raw record
    // but Git renders it as a deletion patch followed by an addition.
    if (status === 'T') {
      records.push({ path, status: 'D', before, after: '000000' },
        { path, status: 'A', before: '000000', after });
    } else {
      records.push({ path, oldPath, status, before, after });
    }
  }

  // A real patch header starts at column zero. Hunk lines always have
  // a one-character indicator, even if their payload starts with "diff --git".
  const patches = raw.subarray(end + 2).toString('latin1').split(/(?<=\n)(?=diff --git )/);
  if (records.length !== patches.length || !patches.every(p => p.startsWith('diff --git '))) {
    throw new Error('Git paths and patches do not match. Resolve conflicts or narrow the path selection.');
  }
  return records.map((record, i) => {
    const bytes = Buffer.from(patches[i], 'latin1');
    return { ...record, patch: isUtf8(bytes) ? bytes.toString() : null };
  });
}
