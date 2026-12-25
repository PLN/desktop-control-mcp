# Configuration

Targets live in a JSON file. Everything about the server process itself comes from
[environment variables](#environment-variables). Any mistake stops the server at startup with a message that
names the target and the field; `desktop-control-mcp check` shows the same messages without serving.

- [The target file](#the-target-file)
- [Arming](#arming)
- [Secrets](#secrets)
- [TLS](#tls)
- [Backend: `vnc`](#backend-vnc)
- [Backend: `proxmox`](#backend-proxmox)
- [Backend: `pikvm`](#backend-pikvm)
- [Several monitors](#several-monitors)
- [Settings for every target](#settings-for-every-target)
- [Environment variables](#environment-variables)

## The target file

Set `DCM_TARGETS_FILE` to its path, or put the JSON itself in `DCM_TARGETS`.

```json
{
  "default": "win-desk",
  "defaults": { "screenshot": { "maxWidth": 1280, "maxHeight": 800 } },
  "targets": {
    "win-desk": {
      "backend": "vnc",
      "armInput": true,
      "vnc": { "host": "win-desk.example.net", "tls": { "mode": "plain" }, "passwordFile": "/secrets/win-desk" }
    }
  }
}
```

| Field | Meaning |
|---|---|
| `default` | The target a tool uses when the call names none. Required with more than one target |
| `defaults` | [Settings](#settings-for-every-target) for every target that does not set its own |
| `targets` | The machines by name: lower-case letters, digits, `-` and `_`, at most 32 characters |

Each target names its `backend` and has one block with the same name. Unknown fields are errors, and so are
two targets that point at the same machine.

## Arming

Looking at the screen is always allowed. Everything below needs a gate, and all four are off by default:

| Setting | Gate | Allows |
|---|---|---|
| `armInput` | `input` | Keyboard and pointer, waking the display, keep-awake, pointer calibration |
| `armClipboard` | `clipboard` | Reading and writing the remote clipboard |
| `armMedia` | `media` | Listing, mounting and ejecting images |
| `armPower` | `power` | Power actions |

A session also has a ceiling, which depends on how the client connects. An action needs both the target's
gate and the session's:

| Variable | Sessions | Default |
|---|---|---|
| `DCM_STDIO_ARM` | MCP over stdio | all gates |
| `DCM_CLI_ARM` | `call --local` | all gates |
| `DCM_HTTP_ARM` | MCP over HTTP | none |

The value is a comma-separated list, such as `DCM_HTTP_ARM=input,media`.

## Secrets

Secrets never go in the target file or on a command line. Each is a file, or a systemd credential:

| Field | Credential instead of a file |
|---|---|
| `passwordFile` (`vnc`, `pikvm`) | `passwordCredential` |
| `tokenSecretFile` (`proxmox`) | `tokenSecretCredential` |

One newline at the end of the file is ignored. Restrict the file to the user that runs the server
(`chmod 600`); the server warns when others can read it. Secrets are removed from results and logs.

## TLS

Every backend block needs `tls`, so that an unprotected connection is always a choice you made:

| `mode` | Meaning | For |
|---|---|---|
| `verify` | Normal certificate check against the authorities that Node.js and the system trust | `proxmox`, `pikvm` |
| `pin` | Accept only the certificate in `certFile`. The usual choice for self-signed certificates | `proxmox`, `pikvm` |
| `insecure` | Encrypted, but the certificate is not checked. Logged at startup | `proxmox`, `pikvm` |
| `plain` | No encryption. Logged at startup | `vnc`, and `pikvm` with an `http://` address |

To pin a certificate, set `"tls": { "mode": "pin", "certFile": "/path/lab-vm.pem" }` and run
`desktop-control-mcp pin lab-vm` once. It saves the certificate the machine presents and prints the
fingerprint. Compare that with the machine's own before you rely on it.

## Backend: `vnc`

```json
"win-desk": {
  "backend": "vnc",
  "armInput": true,
  "armClipboard": true,
  "vnc": {
    "host": "win-desk.example.net",
    "port": 5900,
    "flavor": "tightvnc",
    "passwordFile": "/secrets/win-desk",
    "tls": { "mode": "plain" }
  }
}
```

| Field | Default | Meaning |
|---|---|---|
| `host` | required | Host name or address |
| `port` | `5900` | |
| `tls` | required | Only `{ "mode": "plain" }` |
| `passwordFile`, `passwordCredential` | none | VNC authentication uses only the first 8 characters |
| `flavor` | `generic` | `tightvnc`, `tigervnc`, `qemu` or `generic`: sets defaults that suit that server |
| `shared` | `true` | `false` disconnects other viewers |
| `encodings` | `["zrle", "copyrect", "raw"]` | Encodings to offer |
| `keyboard.shift` | by flavor | Who applies Shift to typed characters: `server` or `client` |
| `scrollAxes` | by flavor | `vertical` or `both` |
| `pointerPos` | `false` | Ask the server for its pointer position |
| `frameLatencyMs` | by flavor | Typical time between input and the picture that shows it |

With TightVNC, use its full-control password. With the view-only password the server accepts input and
silently ignores it.

## Backend: `proxmox`

```json
"lab-vm": {
  "backend": "proxmox",
  "armInput": true,
  "armPower": true,
  "armMedia": true,
  "proxmox": {
    "apiUrl": "https://pve.example.net:8006",
    "vmid": 104,
    "tokenId": "automation@pve!desktop",
    "tokenSecretFile": "/secrets/pve-token",
    "tls": { "mode": "pin", "certFile": "/secrets/pve.pem" },
    "powerActions": ["on", "shutdown", "reboot"],
    "isoStorage": "local"
  }
}
```

| Field | Default | Meaning |
|---|---|---|
| `apiUrl` | required | Address of the API, without a path |
| `vmid` | required | Number of the VM |
| `node` | found | Node that runs the VM. When left out it is looked up, also after a migration |
| `tokenId` | required | `user@realm!token` |
| `tokenSecretFile`, `tokenSecretCredential` | one required | Secret of the API token |
| `tls` | required | `verify`, `pin` or `insecure` |
| `powerActions` | all | Actions to allow: `on`, `shutdown`, `off`, `reset`, `reboot`, `suspend`, `resume` |
| `powerTimeoutMs` | 180 s for `shutdown` and `reboot`, else 60 s | Time limit per action, for example `{ "shutdown": 300000 }` |
| `isoStorage` | none | Storage that holds ISO images. Without it there are no media tools |
| `cdromSlot` | `ide2` | CD-ROM drive to use |
| `frameLatencyMs` | `150` | Typical time between input and the picture that shows it |

Use an API token with privilege separation and give it only these privileges, on only the VMs it needs:
`VM.Console` and `VM.Audit`; for power also `VM.PowerMgmt`; for media also `VM.Config.CDROM`, and
`Datastore.Audit` on the storage.

A VM with the USB tablet device has an exact pointer. Without it the pointer is relative: it works, but each
click takes a second or two.

## Backend: `pikvm`

```json
"rack-pc": {
  "backend": "pikvm",
  "armInput": true,
  "armMedia": true,
  "pikvm": {
    "url": "https://pikvm.example.net",
    "username": "admin",
    "passwordFile": "/secrets/pikvm",
    "tls": { "mode": "pin", "certFile": "/secrets/pikvm.pem" },
    "atx": "unwired"
  }
}
```

| Field | Default | Meaning |
|---|---|---|
| `url` | required | Address of the PiKVM, without a path |
| `username` | `admin` | |
| `passwordFile`, `passwordCredential` | one required | |
| `tls` | required | `verify`, `pin` or `insecure`; `plain` with an `http://` address |
| `atx` | `unwired` | Set to `wired` if the ATX board is connected to the machine; power actions need it |
| `frameLatencyMs` | `250` | Typical time between input and the picture that shows it |
| `streamLingerMs` | `30000` | How long the video stream stays open after the last screenshot |
| `captureStartMs` | `4000` | How long a screenshot waits for the capture to start |

If clicks land beside their target, for example because the machine has more monitors than the PiKVM
captures, ask the agent to run `desktop_pointer_calibrate`. It lasts until the screen size, the connection or
the pointer mode changes.

## Several monitors

Name the monitors of a target, and each screenshot and click addresses one of them:

```json
"displays": [
  { "name": "left", "x": 0, "y": 0, "width": 1920, "height": 1080 },
  { "name": "right", "x": 1920, "y": 0, "width": 1920, "height": 1080, "primary": true }
],
"defaultDisplay": "right"
```

Without `displays`, monitors that the server reports are named `d1`, `d2` and so on. Otherwise the whole
picture is one display. `all` always means the whole picture.

## Settings for every target

All of these except `backend`, `displays`, `defaultDisplay` and `adjacentMonitors` can also go in `defaults`.

| Field | Default | Meaning |
|---|---|---|
| `backend` | required | `vnc`, `proxmox` or `pikvm` |
| `description` | none | Shown to the agent; say what the machine is for |
| `armInput`, `armClipboard`, `armMedia`, `armPower` | `false` | See [Arming](#arming) |
| `keyboardLayout` | `en-US` | The only layout so far |
| `displays`, `defaultDisplay` | none | See [Several monitors](#several-monitors) |
| `adjacentMonitors` | none | Monitors that are not captured, for finding a lost pointer: `[{ "side": "left", "width": 2560, "height": 1440 }]` |
| `screenshot` | 1280 × 800, `jpeg`, quality 70 | `maxWidth`, `maxHeight`, `format` (`jpeg`, `png`, `webp`) and `quality` |
| `ocr` | `DCM_OCR_LANGS` | `langs`, such as `["eng", "deu"]`, and `minConf`: ignore words below this confidence (0 to 100) |
| `pointer.mode` | `auto` | Preferred mode, `absolute` or `relative`. Only for a PiKVM that offers both, and only with `pointer.allowModeSwitch` |
| `pointer.allowModeSwitch` | `false` | Let the server switch to `pointer.mode` when it sends input |
| `pointer.verify` | `auto` | When to check the cursor position before a click: `auto`, `always` or `never` |
| `pointer.tolerancePx` | `4` | How uncertain the pointer position may be for a click |
| `pointer.settleMs` | by backend | How long to wait after a movement |
| `pointer.maxDesktopSpan` | `3` | How far to search for a lost pointer, in screens |
| `pointer.hotspot` | detected | Offset of the cursor's tip, `{ "x": 0, "y": 0 }` |
| `idleLingerMs` | `60000` | How long an unused connection stays open |
| `connectTimeoutMs` | `10000` | Time limit for connecting |
| `inputQueueWaitMs` | `15000` | How long an action waits for its turn while another one runs |
| `heldInputMaxMs` | `60000` | Release held keys and buttons after this long without a call from their session |

## Environment variables

There is no `.env` loader. Use the client's `env` setting, `node --env-file`, the service manager or the
container.

| Variable | Default | Meaning |
|---|---|---|
| `DCM_TARGETS_FILE`, `DCM_TARGETS` | one required | The target file, or its JSON |
| `DCM_STDIO_ARM`, `DCM_CLI_ARM`, `DCM_HTTP_ARM` | see [Arming](#arming) | Session ceilings |
| `DCM_PACKS` | all | Tool packs to load, such as `core,vision`. `core` is required |
| `DCM_TOOL_TIMEOUT_MS` | `60000` | Default time limit of one tool call |
| `DCM_MAX_FRAMEBUFFER_PIXELS` | `33177600` | Largest screen accepted (7680 × 4320) |
| `DCM_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. Logs go to stderr |
| `DCM_LOG_FORMAT` | `json` | `json` or `text` |

### Text recognition

| Variable | Default | Meaning |
|---|---|---|
| `DCM_OCR_ENGINE` | `auto` | `auto` uses `tesseract` if it is installed, `host` requires it, `off` disables it |
| `DCM_OCR_TESSERACT_BIN` | `tesseract` | The program to run |
| `DCM_OCR_LANGS` | `eng` | Languages, such as `eng+deu`. Their data must be installed |
| `DCM_OCR_TIMEOUT_MS` | `30000` | Time limit per recognition |
| `DCM_OCR_MAX_PIXELS` | `2500000` | Largest image to recognize at once |

### HTTP server

| Variable | Default | Meaning |
|---|---|---|
| `DCM_HTTP_PORT` | off | Serve MCP over HTTP at `/mcp` on this port instead of on stdio |
| `DCM_HTTP_HOST` | `127.0.0.1` | Address to listen on. The Docker image sets `0.0.0.0` inside the container |
| `DCM_HTTP_BEARER_FILE`, `DCM_HTTP_BEARER` | see below | A single bearer token, at least 32 characters. The systemd credential `dcm-http-bearer` also works. `call` uses this one |
| `DCM_HTTP_BEARER_DIR` | none | Directory of [named tokens](#named-tokens), one file each |
| `DCM_HTTP_TLS_CERT_FILE`, `DCM_HTTP_TLS_KEY_FILE` | none | Serve HTTPS with this certificate and key |
| `DCM_HTTP_ALLOWED_ORIGINS` | none | Browser origins to accept, comma-separated. Requests without an `Origin` header are not affected |
| `DCM_HTTP_MAX_SESSIONS` | `64` | Sessions open at the same time; further ones get HTTP 503. Some clients never close theirs, and an unused one expires after 24 hours. One takes about 50 KB, so a few hundred is fine |
| `DCM_URL` | none | For `call`: the server to talk to, such as `http://127.0.0.1:8770/mcp` |

`GET /healthz` answers `ok` without a token. The server needs at least one token: the single one, a named one,
or both.

#### Named tokens

Give every client its own token, so that you can see which one is in use and replace one without touching the
others. Each file in `DCM_HTTP_BEARER_DIR` holds one token, and the file name is its name: lower-case letters,
digits, `-` and `_`, starting with a letter or digit, at most 32 characters. Hidden files are skipped; any
other file is an error, so that a forgotten backup does not stay valid.

The log line `session opened` shows `tokenName` and the client's address in `from`. The single token is logged
as `default`, so no file can have that name next to it. All tokens have the same rights, and a session only works with the token that opened it.

To replace a token without an interruption for its client:

1. Add the new token under a new name, such as `laptop-2`, and restart the server.
2. Put it in the client and check that its next session logs the new name.
3. Remove the old file and restart. A client that still uses it gets HTTP 401, and the server logs its address
   at most once a minute.

A restart ends the open sessions; clients open a new one. Behind a proxy, `from` is the proxy's address.
