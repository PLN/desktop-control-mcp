# Changelog

## Unreleased

- Named bearer tokens: one file per client in `DCM_HTTP_BEARER_DIR`. The log shows which token opened a
  session and from which address, and which address sent a wrong one.

## 0.1.0 (2026-12-24)

First public release.

- Backends: VNC (RFB 3.8), Proxmox VE consoles and PiKVM.
- MCP on stdio and over Streamable HTTP with a bearer token, and a command-line client.
- Tools for screenshots, keyboard, pointer, clipboard, text recognition, waiting, keep-awake, power, virtual
  media and pointer calibration.
- Closed-loop pointer control for machines that only accept relative movement.
- Docker image and systemd unit.
