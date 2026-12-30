import { Buffer } from 'node:buffer';
import { compare } from './snapshot.mjs';

const sensitive = /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)|credentials\.json|[^/]*\.(?:key|pem|p12|pfx))(?:\/|$)/i;
const controls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/;

function exclusion(file) {
  const names = [file.path, file.oldPath].filter(Boolean);
  if (names.some(n => sensitive.test(n))) return 'sensitive-name';
  if (names.some(n => controls.test(n) || /[\t\r\n]/.test(n))) return 'unusual-path';
  if (file.patch === null) return 'non-utf8';
  if (controls.test(file.patch)) return 'control-character';
}

function delimiter(text) {
  let size = 3;
  for (const match of text.matchAll(/`+/g)) size = Math.max(size, match[0].length + 1);
  return String.fromCharCode(96).repeat(size);
}

function compactHunk(content, coords) {
  if (!coords) return content.endsWith('\n') ? content : content + '\n';
  const [, oldLine, removed = '1', newLine, added = '1'] = coords;
  const position = '@-' + oldLine + ' +' + newLine;
  const lines = content.slice(content.indexOf('\n') + 1);
  // A one-sided hunk can carry one sign for the entire run. Keep the
  // normal Git form for mixed hunks, short runs and missing-EOF markers.
  const sign = removed === '0' ? '+' : added === '0' ? '-' : '';
  const count = sign === '+' ? added : removed;
  if (sign && Number(count) >= 8 && !lines.includes('\n\\ ')) {
    return position + ' | ' + sign + count + ' lines\n' +
      lines.replace(/(?<=^|\n)[+-]/g, '');
  }
  return position + '\n' + lines;
}

function chunksFor(file, compact) {
  const { path, oldPath, status, patch, before, after } = file;
  // Only LF starts a Git line. Unicode line separators can be part of a change.
  const start = patch.search(/(?:^|(?<=\n))@@ /);
  const hunks = start < 0 ? [] : patch.slice(start).split(/(?<=\n)(?=@@ )/);
  let mode = before !== after && before !== '000000' && after !== '000000'
    ? ' (mode ' + before + ' → ' + after + ')' : '';
  const singleMode = before === '000000' ? after : after === '000000' ? before : undefined;
  if (compact && singleMode && singleMode !== '100644') mode = ' (mode ' + singleMode + ')';
  const label = status + ' ' + (oldPath ? oldPath + ' → ' : '') + path + mode;
  const binary = /^Binary files .* differ$/m.test(patch);
  const pieces = hunks.length ? hunks : [binary ? 'Binary change (content omitted).' : 'Metadata change or empty file.'];
  const prefix = compact ? label + '\n' : '';
  const prefixBytes = Buffer.byteLength(prefix);
  return pieces.map((content, i) => {
    const coords = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(content);
    const info = { path, oldPath, status, part: i + 1, parts: pieces.length,
      kind: hunks.length ? 'hunk' : binary ? 'binary' : 'metadata',
      oldLine: coords ? Number(coords[1]) : undefined, newLine: coords ? Number(coords[3]) : undefined };
    let body;
    if (compact) {
      body = compactHunk(content, coords);
    } else {
      const fence = delimiter(label + '\n' + content);
      const marker = pieces.length === 1 ? '' : ' [' + (i + 1) + '/' + pieces.length + ']';
      body = fence + 'diff\n' + label + marker + '\n' + content +
        (content.endsWith('\n') ? '' : '\n') + fence + '\n\n';
    }
    return { prefix, prefixBytes, body, info, bytes: Buffer.byteLength(body) };
  });
}

// Take one chunk per file per round. Shrink the active set so a file
// with thousands of hunks doesn't force repeat scans over finished files.
function* interleave(groups) {
  for (let i = 0; groups.length; i++) {
    const next = [];
    for (const group of groups) {
      yield group[i];
      if (i + 1 < group.length) next.push(group);
    }
    groups = next;
  }
}

export function pack(files, budget, { compact = false, state } = {}) {
  const excluded = [];
  const eligible = [];
  for (const file of files) {
    const reason = exclusion(file);
    if (reason) excluded.push({ path: file.path, reason });
    else eligible.push(file);
  }
  const selection = state ? compare(eligible, state) : { files: eligible };
  const groups = [];
  let patchBytes = 0;
  for (const file of selection.files) {
    patchBytes += Buffer.byteLength(file.patch);
    groups.push(chunksFor(file, compact));
  }
  const total = groups.reduce((n, g) => n + g.length, 0);
  const width = String(total).length;
  const title = n => compact ? '' : '# HunkBudget / ' + String(n).padStart(width, '0') + '\n\n';
  const overhead = Buffer.byteLength(title(1));
  const pages = [];
  const oversized = [];
  let minimum = 0;
  let page;
  for (const chunk of compact ? groups.flat() : interleave(groups)) {
    const needed = overhead + chunk.prefixBytes + chunk.bytes;
    minimum = Math.max(minimum, needed);
    if (needed > budget) {
      oversized.push({ ...chunk.info, requiredBytes: needed });
      continue;
    }
    const startsFile = chunk.info.part === 1 || page?.chunks.at(-1)?.path !== chunk.info.path;
    if (!page || page.bytes + chunk.bytes + (startsFile ? chunk.prefixBytes : 0) > budget) {
      const id = pages.length + 1;
      page = { name: 'page-' + String(id).padStart(Math.max(width, 3), '0') + (compact ? '.txt' : '.md'),
        bytes: overhead, blocks: [title(id)], chunks: [] };
      pages.push(page);
    }
    if (compact && (startsFile || !page.chunks.length)) {
      page.blocks.push(chunk.prefix);
      page.bytes += chunk.prefixBytes;
    }
    page.blocks.push(chunk.body);
    page.bytes += chunk.bytes;
    page.chunks.push(chunk.info);
  }
  const manifest = { budgetBytes: budget, minimumBytes: minimum, totalChunks: total,
    excluded, oversized, pages: pages.map(({ name, bytes, chunks }) => ({ name, bytes, chunks })) };
  if (selection.delta) manifest.delta = selection.delta;
  return { manifest, patchBytes, snapshot: selection.snapshot, render: i => pages[i].blocks.join('') };
}

// Use only eligible Git patches as the baseline. Never count exclusions as savings.
export function summarize({ manifest, patchBytes }) {
  const { pages, budgetBytes, minimumBytes, totalChunks, excluded, oversized } = manifest;
  const ready = totalChunks > 0 && oversized.length === 0;
  function measure(bytes, chunks) {
    const savedBytes = patchBytes - bytes;
    return { bytes, chunks, savedBytes,
      savedPercent: patchBytes ? Number((100 * savedBytes / patchBytes).toFixed(2)) : null };
  }
  return {
    patchBytes, budgetBytes, minimumBytes, totalChunks,
    excludedFiles: excluded.length, oversizedChunks: oversized.length,
    ...(manifest.delta && { unchangedFiles: manifest.delta.unchangedFiles, absentFiles: manifest.delta.absent.length }),
    pageCount: ready ? pages.length : 0,
    firstPage: ready ? measure(pages[0].bytes, pages[0].chunks.length) : null,
    allPages: ready ? measure(pages.reduce((sum, p) => sum + p.bytes, 0), totalChunks) : null
  };
}
