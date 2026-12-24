# Contributing

Bug reports and pull requests are welcome. For a larger change, such as a new backend, please open an issue
first so we can agree on the approach.

## Reporting a bug

Include the version, the backend and the remote server (for example TightVNC 2.8), and the error the tool
returned. `desktop-control-mcp check --probe` and a log with `DCM_LOG_LEVEL=debug` often show the cause. The
log leaves out secrets but not host names, so look through it before you post it. Report vulnerabilities as
described in [SECURITY.md](SECURITY.md).

## Development

```sh
npm ci --ignore-scripts
npm run typecheck
npm run lint:deps      # module layering
npm run lint:scripts   # no unapproved install scripts among the dependencies
npm test               # about a minute; runs against mock servers only
```

- `src/api/` holds the contracts, `src/core/` the engine, `src/backends/` the ways to reach a machine, and
  `src/frontends/` the transports and tool packs. `npm run lint:deps` enforces which may import which.
- [docs/design.md](docs/design.md) explains why things are the way they are. Comments refer to its sections
  as §4.2.
- Tests cover designed behaviour and bugs that really happened. They never connect to a real server.
- [AGENTS.md](AGENTS.md) has the same rules for coding agents.

## Origin of the code

This project is Apache-2.0 and is written from specifications and its own design. Do not copy or adapt code
from other remote-desktop or MCP server projects, in particular GPL-licensed ones. By contributing you agree
that your contribution is licensed under Apache-2.0.
