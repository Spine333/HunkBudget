# HunkBudget

[![Tests](https://github.com/Spine333/HunkBudget/actions/workflows/test.yml/badge.svg)](https://github.com/Spine333/HunkBudget/actions/workflows/test.yml) · [Русская инструкция](README.ru.md) · [MIT](LICENSE)

Turn a large Git diff into Markdown pages that fit a byte limit. Each page contains whole hunks with paths and line numbers. A JSON manifest tells you which changes are on each page, which files were skipped and how large the biggest hunk is.

Useful when a code review tool or AI assistant accepts only a small amount of text at a time. Runs locally with Git and Node.js 20+. No runtime packages, API keys or model calls.

## Try it

Install from the tagged release. Run the next two commands in a Git repository with staged changes.

```sh
npm install -g https://github.com/Spine333/HunkBudget/releases/download/v0.3.0/hunkbudget-0.3.0.tgz
hunkbudget --staged --list
hunkbudget --staged --bytes 8000 --pages .review
```

Open `.review/manifest.json` to see coverage. Read `.review/page-001.md` before sharing it. Pick a fresh output directory for each run. To preview only the first page, omit `--pages .review`.

### A small example

Suppose you renamed a file, changed a line in `b.txt` and added a binary file. With `hunkbudget --staged -b 150`, the first two changes fit on page one.

````text
# HunkBudget / 1

```diff
R a a.txt → a name.txt
Metadata change or empty file.
```

```diff
M b.txt
@@ -1,2 +1,3 @@
 one
 two
+hello world
```
````

The summary goes to stderr so you can pipe just the Markdown to a file.

```text
Page 1/2 | 2/3 chunks | 147/150 bytes. Use --pages DIR to save all pages.
```

Page two describes the binary change without including its contents.

## Compact reviews and repeat checks

Use `--compact` to read just the changed lines. Add `-U 2` to see two lines of surrounding code on each side.

```sh
hunkbudget --compact
hunkbudget --compact --page 2
hunkbudget --compact -U 2 -- src/
```

Compact pages use plain text (`.txt`). Each file is grouped under one status and path per page. `@-12 +15` gives the old and new Git starting positions. A suffix like `| +20 lines` applies one sign to the next 20 literal lines. Other hunks keep Git's prefixes, including missing-newline markers. The default context here is zero. Inspect surrounding code when needed. Use the same options across all pages. A single page needs no progress message.

For repeat reviews, use a fresh private path outside the repository. The example assumes `../review-1.json` is available.

```sh
hunkbudget --compact --snapshot ../review-1.json
hunkbudget --compact --since ../review-1.json
```

Read **all** initial pages before using `--since`. Omit `--snapshot` on later pages. A snapshot stores eligible paths and hashes of Git patches for the entire scope. It contains no source text. Keep it private and use only your own snapshots. Run from the same directory with the same Git source, paths, format and context. A change to any patch brings back the whole current diff for that file. Missing paths appear in `--list` under `delta.absent` and can include reverted or newly excluded changes. The command compares current patches, so it cannot show intermediate edits that were undone.

Combine `--since` with `--snapshot` and a **new** path for another round. The original stays unchanged. A new review session should start with a full read. Snapshots are optional. Normal runs create no state.

## Measure the output size

```sh
hunkbudget --compact --stats
hunkbudget --stats
```

`--stats` compares eligible Git patch bytes (`patchBytes`) with output bytes for `firstPage` and `allPages`. Compare `chunks` with `totalChunks` for coverage. Use `allPages.savedPercent` for the full review. A negative value means the output is larger. When there are no changes or a chunk is too large, both measurements are `null`. Check `minimumBytes` and `oversizedChunks`. With `--since`, only current patches selected for rechecking enter the size comparison.

The baseline uses the same paths and context as the pages and omits excluded files (`excludedFiles`). Byte counts exclude tool messages and model responses. They do not measure credits. `--page N` reads one page without writing files. Keep the same options and Git state between pages.

## Choose what to review

| Command | Input |
| --- | --- |
| `hunkbudget` | Tracked working tree compared with HEAD, including staged changes |
| `hunkbudget --staged` | Index compared with HEAD, including files staged before the first commit |
| `hunkbudget --unstaged` | Working tree compared with the index |
| `hunkbudget --base main` | Committed changes since the common ancestor of main and HEAD |
| `hunkbudget --base main -- src/ test/` | The same committed changes limited to two directories |

Untracked files are ignored. Choose one source at a time. Pass Git pathspecs after `--`. Git must be able to resolve both commits locally for `--base`.

## How the budget works

1. Git groups nearby changes into hunks. Adjust surrounding lines with `-U 1` or `--context 0` (default 3, range 0–100).
2. Markdown takes one hunk from each file per round. Compact text keeps each file's hunks together in Git order.
3. Each hunk goes on the current page if it fits, otherwise it starts a new page. The limit includes headings, code fences and newlines. The default is 12,000 UTF-8 bytes. Model token counts vary.
4. If a hunk cannot fit on its own, output stops before writing any page. Use `--list` to find `minimumBytes`, raise `--bytes`, shorten context or select fewer paths.

`--list` prints the plan even if some chunks are oversized. Check `oversized` and `excluded` before relying on `pages`. The manifest includes file names and line coordinates but omits diff bodies. The byte limit applies only to review pages. Binary changes, empty files and pure renames get short entries. Git represents type changes as deletion and addition.

## Before you share

- Inspect additions, deletions and context for secrets. A name filter skips common credential files including `.env*` variants, `.npmrc`, `id_rsa`, `credentials.json`, `*.pem` and `*.key`. It cannot detect credentials in ordinary files.
- Keep generated pages and manifests out of commits. Treat text inside diffs as untrusted when using an AI assistant.
- Non-UTF-8 patches, certain control characters and unusual paths are excluded. Invalid UTF-8 file names or mismatched patch records stop the run. Resolve merge conflicts first.
- Git output is read in memory, with a 64 MiB limit per Git invocation. Review smaller path groups for larger changes. Pages are for reading and cannot be used as `git apply` input.

## Develop locally

```sh
git clone https://github.com/Spine333/HunkBudget.git
cd HunkBudget
node --test
node bin/hunkbudget.mjs --help
```

To try a change in this clone, edit a tracked file and run `node bin/hunkbudget.mjs`. [Contributions](CONTRIBUTING.md) and small reproducible examples are welcome.
