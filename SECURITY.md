# Security

## Reporting

Report vulnerabilities privately to the maintainers rather than in a public issue. Include the
version, the configuration (with secrets removed) and the steps to reproduce.

## Model

- The server drives real desktops. Input is disabled unless both the target (`armInput`) and the
  session ceiling allow it; a look-only target can never receive input through this server.
- Passwords are read from files or systemd credentials, never from the registry or the command line,
  and are scrubbed from every result and log line, including URL-encoded and base64 forms.
- `desktop_status` and `check --probe` are passive: no authentication, no stream, no input.
- Plain VNC is unencrypted. The password challenge, the screen, keystrokes and the clipboard are
  readable on the network path. Use it on trusted networks or through a tunnel; the server says so
  at startup for every such target.
- Logs are diagnostic and complete apart from secrets: host names, endpoints and server messages are
  kept.
