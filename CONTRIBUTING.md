# Contributing

Use Node.js 20 or newer and Git. Run `node --test` from the repository root. Integration tests create temporary Git repositories with local identities. No package install is required.

For a bug report, include your OS, `node --version`, `git --version`, the exact command and a small example using invented files. Replace private paths and content before posting. English and Russian are both welcome.

For a pull request, describe the user-visible change and include a regression test. Keep CLI behavior in `bin/`, Git parsing in `lib/git.mjs` and page construction in `lib/pack.mjs`. Preserve whole hunks, exact UTF-8 byte accounting and explicit reporting of omissions.
