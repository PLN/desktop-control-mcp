#!/bin/sh
# Runs a desktop-control-mcp command (serve, tools, check, call, ...); anything else is run as given.
set -eu
if [ "$#" -eq 0 ]; then set -- serve; fi
case "$1" in
  serve|tools|check|call|pin|pair|--help|-h|--version)
    exec node /app/dist/main.js "$@"
    ;;
  *)
    exec "$@"
    ;;
esac
