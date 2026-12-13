# Contributing

## Setup

```bash
npm ci
npm run typecheck
npm run build
npm test
```

Node.js 22+ is required.

## Workflow

1. Branch from `main` (`feat/...`, `fix/...`, `chore/...`).
2. Open a pull request against `main`. CI must pass on all platforms.
3. Squash or merge after review.

## Rules

- Never invent Google private endpoints or DOM selectors. Verify them with `flowmusic probe` or live inspection first.
- Billed tasks must never be retried automatically.
- Do not commit cookies, tokens, `.probe-logs/`, or generated audio.
- Code comments are written in concise Chinese and explain the purpose and the reason, not the obvious.
- Prefer plain `if/else`, `for`, `try/catch/finally`, early returns, and no new dependencies without discussion.

## Releasing (GitHub Release & npm OIDC Trusted Publishing)

Pushing a version tag matching `package.json` (e.g. `v0.3.0`) triggers `.github/workflows/release.yml`, which builds, runs all tests, packs `flowmusic-mcp-<version>.tgz` + `SHA256SUMS.txt`, and publishes a GitHub Release automatically.

To enable tokenless npm publishing via OIDC Trusted Publishing (recommended over static `NPM_TOKEN`):

1. Publish the initial version or create the package on npmjs.com, then configure **Trusted Publisher** for `LSY456/flowmusic-mcp` with workflow file `release.yml`.
2. In GitHub repo Settings → Secrets and variables → Actions → **Variables**, add `NPM_TRUSTED_PUBLISHING` = `true`.
3. Push the next `v*` tag; `release.yml` will automatically run `npm publish --provenance --access public` using `id-token: write`.
