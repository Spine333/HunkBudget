import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function reviewScope(options, paths) {
  const { staged, unstaged, base, context, compact, since } = options;
  const scope = digest([process.cwd(), staged, unstaged, base, paths, context, compact]);
  if (since === undefined) return { scope };
  const text = readFileSync(since, 'utf8');
  let saved;
  try {
    saved = JSON.parse(text);
  } catch {
    throw new Error('Invalid HunkBudget snapshot.');
  }
  if (saved?.version !== 1 || !Array.isArray(saved.files) ||
      !saved.files.every(entry => Array.isArray(entry) && entry.length === 2 &&
        typeof entry[0] === 'string' && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(entry[0]) &&
        typeof entry[1] === 'string' && /^[0-9a-f]{64}$/.test(entry[1]))) {
    throw new Error('Invalid HunkBudget snapshot.');
  }
  if (saved.scope !== scope) {
    throw new Error('Snapshot scope differs. Use the same directory, source, paths, format and context.');
  }
  return { scope, previous: new Map(saved.files) };
}

// A type change can contain two patches for one path. Compare them together.
// Store only eligible paths and fingerprints, never source text or exclusions.
export function compare(files, { scope, previous }) {
  const byPath = new Map();
  for (const file of files) {
    if (!byPath.has(file.path)) byPath.set(file.path, []);
    byPath.get(file.path).push(digest(file));
  }
  const entries = Array.from(byPath, ([path, parts]) => [path, digest(parts)]);
  const snapshot = { version: 1, scope, files: entries };
  if (!previous) return { files, snapshot };
  const unchanged = new Set();
  for (const [path, hash] of entries) {
    if (previous.get(path) === hash) unchanged.add(path);
  }
  const absent = [...previous.keys()].filter(path => !byPath.has(path));
  const delta = { unchangedFiles: unchanged.size, absent };
  return { files: files.filter(f => !unchanged.has(f.path)), snapshot, delta };
}
