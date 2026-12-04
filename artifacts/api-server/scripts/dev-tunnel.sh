#!/bin/sh
export PORT="${PORT:-8080}"
BIN="$HOME/.ngrok-bin/ngrok"
mkdir -p "$HOME/.ngrok-bin" "$HOME/.config/ngrok"
if [ ! -x "$BIN" ]; then curl -fsSL -o /tmp/n.tgz https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-linux-amd64.tgz && tar -xzf /tmp/n.tgz -C "$HOME/.ngrok-bin" && chmod +x "$BIN"; fi
if [ ! -f "$HOME/.config/ngrok/ngrok.yml" ]; then "$BIN" config add-authtoken "$NGROK_AUTHTOKEN"; fi
( while true; do "$BIN" http 127.0.0.1:8080 --log=stdout >> "$HOME/ngrok.log" 2>&1; sleep 3; done ) &
exec pnpm run dev
