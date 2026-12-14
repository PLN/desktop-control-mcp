# Agent notes

- **Clean room.** This repository is Apache-2.0 and is written from its design document and primary
  specifications (RFC 6143, rfbproto, X.Org keysyms, the MCP SDK docs). Do not read, copy or adapt
  code from other remote-desktop or MCP server implementations, in particular GPL-licensed ones.
- **Layering** is enforced by `npm run lint:deps`: `api/` imports nothing else; `rfb/` imports nothing
  from the project; `core/` imports only `api/`; a backend never imports another backend; only
  `compose.ts` names concrete plugins.
- **Tests** use `test/support/mock-rfb-server.ts`. They must never connect to a live server. Test the
  designed behaviour and failures actually found; do not pad.
- **Secrets** never appear in results or logs: register them with the redactor when loaded. Never
  commit a password file.
- **Errors** are `ControlError`s with a situation-first message, a code and cause from §12 of the
  design, `input: not_sent | unknown` where input was involved, and at most one `next` step.
- Before committing: `npm run typecheck && npm run lint:deps && npm test`.
