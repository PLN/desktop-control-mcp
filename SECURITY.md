# Security

## Reporting

Please do not open a public issue for a vulnerability. Use
[private vulnerability reporting](https://github.com/PLN/desktop-control-mcp/security/advisories/new)
instead, and include the version, the configuration (with secrets removed) and the steps to reproduce.
Only the latest version gets fixes.

## Model

- The server drives real desktops. Input is disabled unless both the target (`armInput`) and the
  session ceiling allow it; a look-only target can never receive input through this server.
- Passwords are read from files or systemd credentials, never from the registry or the command line,
  and are scrubbed from every result and log line, including URL-encoded and base64 forms.
- The HTTP transport never runs without a bearer token, listens on loopback by default, refuses browser
  origins that are not listed, and is look-only until `DCM_HTTP_ARM` says otherwise. The token gives
  access to every configured target: treat it like the passwords behind it.
- What is on a remote screen can try to steer the agent that reads it (prompt injection). The server never
  acts on screen content by itself, but it cannot stop an agent from doing so. Arm only what a task needs.
- `desktop_status` and `check --probe` are passive: no authentication, no stream, no input.
- Plain VNC is unencrypted. The password challenge, the screen, keystrokes and the clipboard are
  readable on the network path. Use it on trusted networks or through a tunnel; the server says so
  at startup for every such target.
- Logs are diagnostic and complete apart from secrets: host names, endpoints and server messages are
  kept. Look through them before you attach them to an issue.
