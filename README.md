# Desktop Control MCP

An MCP server that lets an agent see and operate remote desktops: screenshots whose pixels are the
coordinate space, keyboard and pointer input with ordering and release guarantees, and a passive
status that never logs in. Licensed under Apache-2.0.

**Status: Phase 1a.** One backend (`vnc`, RFB 3.8 with `None` and `VncAuth`; Raw, CopyRect and ZRLE),
one transport (MCP on stdio) and the `core` tool pack. HTTP, OCR, displays by name, keep-awake,
clipboard tools, Proxmox, PiKVM, RDP and Moonlight are later phases of the design.

## Requirements

Node.js 22.9 or later. `npm ci --ignore-scripts` installs everything; no dependency needs an install
script.

```sh
npm ci --ignore-scripts
npm run build
```

## Configuration

Targets live in a JSON registry, given as a file (`DCM_TARGETS_FILE`) or inline (`DCM_TARGETS`).
Secrets are never inline: a password is a file (`passwordFile`) or a systemd credential
(`passwordCredential`). Every target must say how its transport is secured; plain VNC has to be
chosen explicitly and is logged as unencrypted at startup.

```json
{
  "targets": {
    "win-desk": {
      "backend": "vnc",
      "description": "Windows 11 test machine",
      "armInput": true,
      "vnc": {
        "host": "win-desk.lan",
        "port": 5900,
        "flavor": "tightvnc",
        "passwordFile": "/etc/desktop-control/win-desk.vnc",
        "tls": { "mode": "plain" }
      }
    }
  }
}
```

Input is off unless armed twice: the target's `armInput` and the session ceiling
(`DCM_STDIO_ARM`, `DCM_CLI_ARM`; default all gates). A target that is not armed is look-only.

| Variable | Meaning |
|---|---|
| `DCM_TARGETS_FILE` / `DCM_TARGETS` | The registry, as a file or as inline JSON |
| `DCM_STDIO_ARM`, `DCM_CLI_ARM` | Gate ceilings (`input,clipboard,media,power`) of stdio sessions and of `call --local` |
| `DCM_LOG_LEVEL`, `DCM_LOG_FORMAT` | `debug`/`info`/`warn`/`error`; `json` (default) or `text`. Logs go to stderr |
| `DCM_TOOL_TIMEOUT_MS` | Default deadline of one tool call (60 000) |
| `DCM_MAX_FRAMEBUFFER_PIXELS` | Largest framebuffer accepted (33 177 600, i.e. 7680 x 4320) |
| `DCM_PACKS` | Tool packs to load (`core`) |

There is no `.env` loader; use `node --env-file`, the service manager or the container environment.

## Commands

```sh
desktop-control-mcp                       # serve MCP on stdio
desktop-control-mcp tools [--json]        # the tools this configuration exposes, per ceiling
desktop-control-mcp check [--probe]       # validate the registry; --probe: passive reachability
desktop-control-mcp call --local desktop_screenshot '{"maxWidth":1280}' --out shot.jpg
```

`check --probe` and `desktop_status` never authenticate to a desktop, never start a stream and never
send input. `call --local` runs only tools that keep no state between calls.

## Tools (core pack)

`desktop_targets`, `desktop_status`, `desktop_screenshot`, `desktop_key`, `desktop_type`,
`desktop_mouse_move`, `desktop_mouse_click`, `desktop_mouse_scroll`, `desktop_mouse_drag`,
`desktop_release_all`.

Mouse coordinates are always pixels of an image this server returned, named by its `frameId`; the
server maps them to the screen. Held keys and buttons belong to the session that pressed them and are
released when it ends, when it goes quiet for `heldInputMaxMs`, or by `desktop_release_all`.

## Development

```sh
npm run typecheck
npm run lint:deps      # module layering (api <- core <- backends/frontends/cli <- compose <- main)
npm run lint:scripts   # no unapproved install scripts in the lockfile
npm test               # unit and integration tests against an in-process mock RFB server
```

The tests never connect to a real VNC server. `scripts/spike-tightvnc.mjs` is the manual Phase 0
spike against a real TightVNC server; see `docs/spikes.md`.
