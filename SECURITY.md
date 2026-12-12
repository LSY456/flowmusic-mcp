# Security Policy

## Reporting a vulnerability

Please report security issues privately through GitHub Security Advisories:
https://github.com/LSY456/flowmusic-mcp/security/advisories/new

Do not open public issues for vulnerabilities, and never attach cookies, tokens or raw `.probe-logs/` files.

## Scope and design notes

- Login state lives only in the dedicated Chrome profile (`~/.flowmusic-mcp/chrome-profile`). The tool never exports or stores cookies or tokens.
- Auth headers are read in memory only and never written to disk or logs.
- Probe logs are sanitized, and `.probe-logs/` is excluded from git and from the npm package.
- Proxy credentials are stripped from logs, errors, `doctor` and MCP output.
- This is an unofficial project and is not affiliated with Google.
