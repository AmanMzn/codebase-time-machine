# ⏳ Codebase Time Machine

**"Why does this code look like this?"** Trace a file, function, or line range back through git history: a timeline of changes classified as `feature` / `fix` / `refactor` / `change`, the origin commit, a risk rating (based on the share of fixes), and the pull requests behind each change.

**Live web app:** https://amanmzn.github.io/codebase-time-machine/

## Web app

A static, no-build single page (`index.html`, `app.js`, `style.css`) that runs entirely in your browser using the GitHub REST API.

- Enter `owner/repo`, a file path, and optionally a symbol (`myFunction`) or line range (`10,40`). A working example is prefilled.
- Optional GitHub token: raises the rate limit (60 → 5000 req/hour) and enables private repos. It is held in memory only and sent only to `api.github.com`.
- Rate limits and API errors are reported with reset times and hints.
- Limits: the 40 most recent commits touching the file are analyzed. Symbol/range filtering is heuristic (it compares the extracted source across versions); use the CLI for exact `git log -L` tracking.

Run locally: open `index.html`, or `python3 -m http.server`.

## CLI

Requires `git`; `gh` is optional (for PR titles/descriptions).

```sh
python3 timemachine.py why path/to/file.py:symbol_or_function --repo /path/to/repo
python3 timemachine.py why src/app.js:10,40 --repo . --no-gh
```

It uses `git log -L` to follow the symbol or line range, classifies each commit, prints origin and risk, and looks up `#123` references via `gh pr view`.

### Classification and risk

Commit messages are matched by keyword: fix/bug/revert… → `fix`; refactor/rename/move… → `refactor`; add/implement/support… → `feature`; otherwise `change`. Risk is **HIGH** with ≥3 fixes or >50% fixes, **MEDIUM** with any fix, else **LOW**.

## License

MIT
