# Desktop Control MCP

An MCP server that lets an agent see and operate remote desktops: screenshots whose pixels are the
coordinate space, keyboard and pointer input with ordering and release guarantees, and a passive
status that never logs in. Licensed under Apache-2.0.

**Status: Phase 2a.** Two backends: `vnc` (RFB 3.8 with `None` and `VncAuth`; Raw, CopyRect and
ZRLE) and `proxmox` (VM consoles through the PVE API and its `vncwebsocket`, with QEMU extended key
events, guest-decided pointer mode, power actions and ISO media). MCP on stdio or Streamable HTTP,
named displays, host OCR through `tesseract`, and the `core`, `vision`, `keep-awake`, `clipboard`,
`power`, `media` and `guides` tool packs. The relative pointer engine, PiKVM, RDP and Moonlight are
later phases of the design.

## Requirements

Node.js 22.9 or later. `npm ci --ignore-scripts` installs everything; no dependency needs an install
script. Text recognition needs the `tesseract` binary with its language data (for example the
`tesseract-ocr` and `tesseract-ocr-eng` packages); without it the OCR tools are simply not listed.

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

A Proxmox VM is reached through the PVE API with an API token; the token needs `VM.Console` and
`VM.Audit`, plus `VM.PowerMgmt` for power, and `VM.Config.CDROM` and `Datastore.Audit` for media.
`tls` is `verify`, `pin` (run `desktop-control-mcp pin <target>` once to write `certFile`) or
`insecure`; `node` may be omitted and is then found, also after a migration.

```json
{
  "targets": {
    "lab-vm": {
      "backend": "proxmox",
      "armInput": true,
      "armPower": true,
      "armMedia": true,
      "proxmox": {
        "apiUrl": "https://pve.example.net:8006",
        "vmid": 104,
        "tokenId": "automation@pve!desktop",
        "tokenSecretFile": "/etc/desktop-control/pve-token",
        "tls": { "mode": "pin", "certFile": "/etc/desktop-control/pve.pem" },
        "powerActions": ["on", "shutdown", "reboot", "reset", "off"],
        "isoStorage": "local",
        "cdromSlot": "ide2"
      }
    }
  }
}
```

Input is off unless armed twice: the target's `armInput` and the session ceiling
(`DCM_STDIO_ARM`, `DCM_CLI_ARM`: default all gates; `DCM_HTTP_ARM`: default none). A target that is
not armed is look-only.

A target with several monitors can name them, so that a screenshot and its clicks address one
monitor: `"displays": [{ "name": "left", "x": 0, "y": 0, "width": 1920, "height": 1080 }, ...]` and
`"defaultDisplay": "left"`. Without that, displays the VNC server reports are named `d1`, `d2`, … in
reading order, and otherwise the whole framebuffer is `all`.

| Variable | Meaning |
|---|---|
| `DCM_TARGETS_FILE` / `DCM_TARGETS` | The registry, as a file or as inline JSON |
| `DCM_STDIO_ARM`, `DCM_CLI_ARM` | Gate ceilings (`input,clipboard,media,power`) of stdio sessions and of `call --local` |
| `DCM_HTTP_PORT` | Serve MCP Streamable HTTP on this port instead of stdio |
| `DCM_HTTP_HOST` | Bind address (`127.0.0.1`) |
| `DCM_HTTP_BEARER_FILE` / `DCM_HTTP_BEARER` | Bearer token of at least 32 characters (or the systemd credential `dcm-http-bearer`); HTTP never runs without one. Also read by `call` |
| `DCM_HTTP_ARM` | Gate ceiling of HTTP sessions (empty: look only) |
| `DCM_HTTP_ALLOWED_ORIGINS` | Origins accepted in an `Origin` header (none) |
| `DCM_HTTP_MAX_SESSIONS` | Concurrent HTTP sessions (64) |
| `DCM_HTTP_TLS_CERT_FILE`, `DCM_HTTP_TLS_KEY_FILE` | Serve HTTPS directly |
| `DCM_URL` | The server `call` talks to, e.g. `http://127.0.0.1:8770/mcp` |
| `DCM_OCR_ENGINE` | `auto` (default: use `tesseract` when found), `host` (required), `off` |
| `DCM_OCR_TESSERACT_BIN`, `DCM_OCR_LANGS` | The binary (`tesseract`) and default languages (`eng`, e.g. `eng+deu`) |
| `DCM_OCR_TIMEOUT_MS`, `DCM_OCR_MAX_PIXELS` | Per recognition: 30 000 ms, 2 500 000 pixels |
| `DCM_LOG_LEVEL`, `DCM_LOG_FORMAT` | `debug`/`info`/`warn`/`error`; `json` (default) or `text`. Logs go to stderr |
| `DCM_TOOL_TIMEOUT_MS` | Default deadline of one tool call (60 000) |
| `DCM_MAX_FRAMEBUFFER_PIXELS` | Largest framebuffer accepted (33 177 600, i.e. 7680 x 4320) |
| `DCM_PACKS` | Tool packs to load (`core,vision,keep-awake,clipboard,power,media,guides`; `core` is required) |

There is no `.env` loader; use `node --env-file`, the service manager or the container environment.

## Commands

```sh
desktop-control-mcp                       # serve MCP on stdio, or on HTTP with DCM_HTTP_PORT
desktop-control-mcp tools [--json]        # the tools this configuration exposes, per ceiling
desktop-control-mcp check [--probe]       # validate the registry; --probe: passive reachability
desktop-control-mcp call --local desktop_screenshot '{"maxWidth":1280}' --out shot.jpg
desktop-control-mcp pin lab-vm            # fetch the target's certificate once, print it, write certFile

# against a running HTTP server: one session across invocations
desktop-control-mcp call desktop_screenshot '{}' --session s.json --out shot.jpg
desktop-control-mcp call desktop_mouse_click '{"x":640,"y":360}' --session s.json
```

`check --probe` and `desktop_status` never authenticate to a desktop, never start a stream and never
send input. `call --local` runs only tools that keep no state between calls; `call` without
`--local` is a client of a running HTTP server and, with `--session <file>`, keeps one MCP session
(and so the `frameId` of a screenshot) across invocations.

## Deployment

`docker/Dockerfile` builds a non-root image on a digest-pinned Node 24 slim base with `tesseract`
(`docker build -f docker/Dockerfile -t desktop-control-mcp .`); `docker/compose.yaml` runs it
read-only with every capability dropped. `deploy/systemd/desktop-control-mcp.service` is a hardened
unit with `DynamicUser=` and `LoadCredential=`. `node scripts/gen-notices.mjs` writes
`THIRD-PARTY-NOTICES.txt` for the installed packages.

## Tools

- **core:** `desktop_targets`, `desktop_status`, `desktop_screenshot` (`display`, `region` zoom,
  `wake`), `desktop_key`, `desktop_type`, `desktop_mouse_move`, `desktop_mouse_click`,
  `desktop_mouse_scroll`, `desktop_mouse_drag`, `desktop_release_all`. Every input tool takes
  `observe: true` for a screenshot after the action has settled.
- **vision:** `desktop_read_text`, `desktop_click_text` (with OCR), `desktop_wait_for` (`text`,
  `gone`, `changed`, `picture`).
- **keep-awake:** `desktop_keep_awake`. **clipboard:** `desktop_clipboard_get`,
  `desktop_clipboard_set`, `desktop_paste`. **power:** `desktop_power` (`off` and `reset` need
  `confirm` set to the target name). **media:** `desktop_media_list`, `desktop_media_mount`,
  `desktop_media_eject`. **guides:** MCP prompts and `desktop_guide`.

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
