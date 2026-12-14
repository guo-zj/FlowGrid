#!/usr/bin/env bash
# Run FlowGrid in the background, detached from the terminal.
#
#   bash flowgrid.sh start | stop | restart | status | logs
#
# The server keeps running after the terminal closes. It does not come back
# after a reboot; see README.md ("Start at login") for that.
# Settings: FLOWGRID_PORT (default 8790), FLOWGRID_HOST (default 127.0.0.1).

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE="$HOME/.flowgrid"
PIDFILE="$STATE/server.pid"
LOG="$STATE/server.log"
PORT="${FLOWGRID_PORT:-8790}"
HOST="${FLOWGRID_HOST:-127.0.0.1}"

pid() { cat "$PIDFILE" 2>/dev/null; }
running() {
  local p; p="$(pid)"
  [ -n "$p" ] && kill -0 "$p" 2>/dev/null && tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null | grep -q "flowgrid.*server.py\|$DIR/server.py"
}

start() {
  if running; then echo "FlowGrid is already running (PID $(pid)). Open http://$HOST:$PORT"; return 0; fi
  mkdir -p "$STATE"
  echo "--- start $(date '+%Y-%m-%d %H:%M:%S') ---" >> "$LOG"
  # setsid: own session, so the terminal's hangup never reaches it. stdin from /dev/null, output to the log.
  setsid nohup python3 -u "$DIR/server.py" --host "$HOST" --port "$PORT" >> "$LOG" 2>&1 < /dev/null &
  echo $! > "$PIDFILE"
  sleep 1
  if running; then
    echo "FlowGrid started (PID $(pid)). Open http://$HOST:$PORT"
    echo "Log: $LOG"
  else
    echo "FlowGrid did not start. Last lines of $LOG:" >&2
    tail -n 8 "$LOG" >&2
    rm -f "$PIDFILE"
    return 1
  fi
}

stop() {
  if ! running; then echo "FlowGrid is not running."; rm -f "$PIDFILE"; return 0; fi
  local p; p="$(pid)"
  kill "$p"
  for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$p" 2>/dev/null || break; sleep 0.3; done
  kill -0 "$p" 2>/dev/null && kill -9 "$p"
  rm -f "$PIDFILE"
  echo "FlowGrid stopped."
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  status) if running; then echo "Running (PID $(pid)) at http://$HOST:$PORT"; else echo "Not running."; fi ;;
  logs) tail -n 40 "$LOG" ;;
  *) echo "Usage: bash $(basename "$0") start|stop|restart|status|logs"; exit 2 ;;
esac
