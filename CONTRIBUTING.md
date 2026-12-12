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
