# Desktop Control MCP

[![ci](https://github.com/PLN/desktop-control-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/PLN/desktop-control-mcp/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

An [MCP](https://modelcontextprotocol.io) server that lets an AI agent see and operate remote desktops.
One set of tools works for every machine, however it is reached:

| Backend | Reaches | Extras |
|---|---|---|
| `vnc` | Any RFB 3.8 server, tested with TightVNC on Windows | Clipboard |
| `proxmox` | Proxmox VE virtual machines, from the first firmware screen | Power actions, ISO images |
| `pikvm` | Physical machines behind a [PiKVM](https://pikvm.org) | Virtual media, ATX power, pointer calibration |

- **Coordinates are pixels of the screenshot the agent was given.** The server maps them to the screen,
  also after scaling, zooming into a region, or picking one of several monitors.
- **The pointer lands where it was told to**, also on machines that only accept relative mouse movement.
  There the server watches the cursor and corrects it before it clicks.
- **Keys and buttons do not stay stuck.** Held input belongs to a session and is released when that
  session ends, goes quiet or loses its connection.
- **Status checks are passive.** They do not log in to a desktop, start a stream or send input.
- **Every target is look-only until you arm it.** Input, clipboard, media and power are separate switches.

**Status:** version 0.1.0, in regular use by its author. Tested live against TightVNC 2.8, Proxmox VE 9.3 and
PiKVM (kvmd 4.244); see [docs/spikes.md](docs/spikes.md). Settings and tools may still change before 1.0.

## Before you start

An agent with this server can do what a person at that desk can do. Text on a remote screen can also try to
steer the agent (prompt injection). Leave targets look-only unless you need more, arm only what the task
needs, and try it on a machine you can afford to lose. [SECURITY.md](SECURITY.md) describes the security
model.

VNC has no encryption here: use it only on a network you trust or through a tunnel such as WireGuard or SSH.

## Quick start

You need [Node.js](https://nodejs.org) 22.19 or later. For the tools that read text on the screen, also
install `tesseract` with its language data (Debian and Ubuntu: `apt install tesseract-ocr`). Without it
those tools are not listed.

```sh
git clone https://github.com/PLN/desktop-control-mcp.git
cd desktop-control-mcp
npm ci --ignore-scripts
npm run build
```

Describe your machines in a file, for example `targets.json`. The password goes in a file of its own:

```json
{
  "targets": {
    "win-desk": {
      "backend": "vnc",
      "description": "Windows 11 test machine",
      "armInput": true,
      "vnc": {
        "host": "win-desk.example.net",
        "flavor": "tightvnc",
        "passwordFile": "/home/me/secrets/win-desk-vnc",
        "tls": { "mode": "plain" }
      }
    }
  }
}
```

Check it before connecting an agent:

```sh
export DCM_TARGETS_FILE=/home/me/targets.json
node dist/main.js check --probe                                    # is it valid, and is each target reachable?
node dist/main.js call --local desktop_screenshot --out shot.jpg   # what does it see?
```

In PowerShell, set the variable with `$env:DCM_TARGETS_FILE = 'C:\path\targets.json'`.

Then add the server to your MCP client. With Claude Code:

```sh
claude mcp add desktop-control -e DCM_TARGETS_FILE=/home/me/targets.json -- node /path/to/desktop-control-mcp/dist/main.js
```

With Codex, in `~/.codex/config.toml`:

```toml
[mcp_servers.desktop-control]
command = "node"
args = ["/path/to/desktop-control-mcp/dist/main.js"]
env = { DCM_TARGETS_FILE = "/home/me/targets.json" }
```

Most other clients take a JSON block like this one:

```json
{
  "mcpServers": {
    "desktop-control": {
      "command": "node",
      "args": ["/path/to/desktop-control-mcp/dist/main.js"],
      "env": { "DCM_TARGETS_FILE": "/home/me/targets.json" }
    }
  }
}
```

Now ask the agent something like *"Take a screenshot of win-desk and tell me what is open."*

[docs/configuration.md](docs/configuration.md) has examples for Proxmox and PiKVM, several monitors, and
every setting.

## Tools

| Pack | Tools |
|---|---|
| `core` | `desktop_targets`, `desktop_status`, `desktop_screenshot`, `desktop_key`, `desktop_type`, `desktop_mouse_move`, `desktop_mouse_click`, `desktop_mouse_scroll`, `desktop_mouse_drag`, `desktop_release_all` |
| `vision` | `desktop_read_text`, `desktop_click_text`, `desktop_wait_for` |
| `keep-awake` | `desktop_keep_awake` |
| `clipboard` | `desktop_clipboard_get`, `desktop_clipboard_set`, `desktop_paste` |
| `power` | `desktop_power` (`off` and `reset` need `confirm` set to the target's name) |
| `media` | `desktop_media_list`, `desktop_media_mount`, `desktop_media_eject` |
| `calibration` | `desktop_pointer_locate`, `desktop_pointer_calibrate`, `desktop_pointer_mode` |
| `guides` | `desktop_guide`: short how-to texts for the agent, also available as MCP prompts |

The server lists only the tools that at least one of your targets supports and has armed. Every image comes
with a `frameId`; coordinates refer to such an image. Input tools take `observe: true` to return a
screenshot once the action has settled, and `desktop_wait_for` replaces sleeping and looking again.

`node dist/main.js tools` shows what your configuration exposes.

## Running it as a service

Over HTTP one server can serve several agents. It needs a bearer token of at least 32 characters and refuses
to start without one. With several clients, give each its own
[named token](docs/configuration.md#named-tokens). HTTP sessions are look-only until you set `DCM_HTTP_ARM`, even on armed targets.

**Docker.** The image includes `tesseract`, runs as a normal user and works with a read-only file system. The
steps to create the token and the target file are at the top of
[docker/compose.yaml](docker/compose.yaml); then:

```sh
docker compose -f docker/compose.yaml up -d
```

**systemd.** [deploy/systemd/desktop-control-mcp.service](deploy/systemd/desktop-control-mcp.service) is a
hardened unit that reads its secrets as systemd credentials.

Connect a client to it:

```sh
claude mcp add --transport http desktop-control http://127.0.0.1:8770/mcp --header "Authorization: Bearer $TOKEN"
```

By default the server listens on the local machine only. To reach it from elsewhere, put it behind a TLS
proxy or an encrypted network, or let it serve HTTPS itself
([settings](docs/configuration.md#http-server)).

## Command line

```sh
desktop-control-mcp                       # serve MCP on stdio, or on HTTP when DCM_HTTP_PORT is set
desktop-control-mcp check [--probe]       # validate the targets; --probe also checks that they are reachable
desktop-control-mcp tools [--json]        # the tools this configuration exposes
desktop-control-mcp pin lab-vm            # fetch a target's certificate and save it for tls mode "pin"
desktop-control-mcp call --local desktop_screenshot '{"maxWidth":1280}' --out shot.jpg

# Against a running HTTP server (DCM_URL, DCM_HTTP_BEARER_FILE), one session across several commands:
desktop-control-mcp call desktop_screenshot --session s.json --out shot.jpg
desktop-control-mcp call desktop_mouse_click '{"x":640,"y":360}' --session s.json
```

`desktop-control-mcp` stands for `node dist/main.js`. The JSON arguments are quoted for Linux, macOS and
PowerShell 7; `cmd.exe` needs `"{\"maxWidth\":1280}"` and Windows PowerShell 5.1 `'{\"maxWidth\":1280}'`.

With Docker, run a command in the container:

```sh
docker compose -f docker/compose.yaml exec desktop-control-mcp dcm-entrypoint check --probe
```

The container can write only to `/tmp` and `/data`, so put `--out` and `--session` files there. For `call`
without `--local`, add `--url http://127.0.0.1:8770/mcp`.

## Limitations

- VNC over TLS (VeNCrypt) is not supported. Of the VNC encodings, it uses ZRLE, CopyRect and Raw.
- The only keyboard layout for key-by-key input is US English. `desktop_type` on VNC also sends other
  characters, if the VNC server accepts them.
- There is no sound, file transfer or live video.
- RDP and Sunshine/Moonlight backends are designed but not built.

## Documentation

- [Configuration](docs/configuration.md): targets, backends and environment variables
- [Security](SECURITY.md): the security model, and how to report a vulnerability
- [Contributing](CONTRIBUTING.md) and the [changelog](CHANGELOG.md)
- [Design](docs/design.md): the architecture, and the § numbers that comments in the code refer to
- [Spikes](docs/spikes.md): what was tested against real servers, and what turned out differently

## License

[Apache-2.0](LICENSE). [NOTICE](NOTICE) names the sources of the key tables.
