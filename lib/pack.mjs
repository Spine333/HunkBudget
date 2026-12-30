import { Buffer } from 'node:buffer';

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

function chunksFor(file) {
  const { path, oldPath, status, patch, before, after } = file;
  // Only LF starts a Git line. Unicode line separators can be part of a change.
  const start = patch.search(/(?:^|(?<=\n))@@ /);
  const hunks = start < 0 ? [] : patch.slice(start).split(/(?<=\n)(?=@@ )/);
  const mode = before !== after && before !== '000000' && after !== '000000'
    ? ' (mode ' + before + ' → ' + after + ')' : '';
  const label = status + ' ' + (oldPath ? oldPath + ' → ' : '') + path + mode;
  const binary = /^Binary files .* differ$/m.test(patch);
  const pieces = hunks.length ? hunks : [binary ? 'Binary change (content omitted).' : 'Metadata change or empty file.'];
  return pieces.map((content, i) => {
    const fence = delimiter(label + '\n' + content);
    const marker = pieces.length === 1 ? '' : ' [' + (i + 1) + '/' + pieces.length + ']';
    const body = fence + 'diff\n' + label + marker + '\n' + content +
      (content.endsWith('\n') ? '' : '\n') + fence + '\n\n';
    const coords = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(content);
    const info = { path, oldPath, status, part: i + 1, parts: pieces.length,
      kind: hunks.length ? 'hunk' : binary ? 'binary' : 'metadata',
      oldLine: coords ? Number(coords[1]) : undefined, newLine: coords ? Number(coords[2]) : undefined };
    return { body, info, bytes: Buffer.byteLength(body) };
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

export function pack(files, budget) {
  const excluded = [];
  const groups = [];
  for (const file of files) {
    const reason = exclusion(file);
    if (reason) excluded.push({ path: file.path, reason });
    else groups.push(chunksFor(file));
  }
  const total = groups.reduce((n, g) => n + g.length, 0);
  const width = String(total).length;
  const title = n => '# HunkBudget / ' + String(n).padStart(width, '0') + '\n\n';
  const overhead = Buffer.byteLength(title(1));
  const pages = [];
  const oversized = [];
  let minimum = 0;
  let page;
  for (const chunk of interleave(groups)) {
    const needed = overhead + chunk.bytes;
    minimum = Math.max(minimum, needed);
    if (needed > budget) {
      oversized.push({ ...chunk.info, requiredBytes: needed });
      continue;
    }
    if (!page || page.bytes + chunk.bytes > budget) {
      const id = pages.length + 1;
      page = { name: 'page-' + String(id).padStart(Math.max(width, 3), '0') + '.md',
        bytes: overhead, blocks: [title(id)], chunks: [] };
      pages.push(page);
    }
    page.blocks.push(chunk.body);
    page.bytes += chunk.bytes;
    page.chunks.push(chunk.info);
  }
  const manifest = { budgetBytes: budget, minimumBytes: minimum, totalChunks: total,
    excluded, oversized, pages: pages.map(({ name, bytes, chunks }) => ({ name, bytes, chunks })) };
  return { manifest, render: i => pages[i].blocks.join('') };
}
