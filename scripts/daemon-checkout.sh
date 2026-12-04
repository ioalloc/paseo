#!/usr/bin/env bash
# Runs a local daemon home (default ~/.paseo) on this checkout's code. See
# docs/development.md#run-the-checkout-as-your-daemon.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DAEMON_HOME="$HOME/.paseo"
BUILD=1
ASSUME_YES=0

usage() {
  cat <<EOF
Usage: npm run daemon:checkout -- [--home <path>] [--no-build] [--yes]

Builds the server stack, stops the home's daemon if it runs, and starts it from this checkout.

  --home <path>  Daemon home (default: ~/.paseo)
  --no-build     Start from the current build
  -y, --yes      Stop a running daemon without asking
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --home)
      DAEMON_HOME="${2:?--home needs a path}"
      shift 2
      ;;
    --no-build)
      BUILD=0
      shift
      ;;
    -y | --yes)
      ASSUME_YES=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# The global `paseo` would start the installed version, and `npm run cli` targets the dev home.
checkout_paseo() {
  node "$ROOT/packages/cli/bin/paseo" "$@"
}

# Build before stopping, so a failed build leaves the running daemon in place.
if [ "$BUILD" = 1 ]; then
  (cd "$ROOT" && npm run build:server)
fi

status_json="$(checkout_paseo daemon status --home "$DAEMON_HOME" --json)"
read -r state desktop_managed pid <<<"$(
  node -e 'const s = JSON.parse(process.argv[1]);
    console.log(s.localDaemon, s.desktopManaged, s.pid ?? "-");' "$status_json"
)"

if [ "$desktop_managed" = true ]; then
  echo "The desktop app manages the daemon of $DAEMON_HOME. Quit the app first." >&2
  exit 1
fi

if [ "$state" != stopped ]; then
  # Stopping the daemon ends the agent this runs under, and this script with it.
  if [ -n "${PASEO_AGENT_ID:-}" ]; then
    echo "Run this from a terminal: stopping the daemon of $DAEMON_HOME would end this agent." >&2
    exit 1
  fi
  if [ "$ASSUME_YES" != 1 ]; then
    if [ ! -t 0 ]; then
      echo "The daemon of $DAEMON_HOME is running (pid $pid). Pass --yes to stop it." >&2
      exit 1
    fi
    read -r -p "Stop the daemon of $DAEMON_HOME (pid $pid) and every agent it runs? [y/N] " answer
    case "$answer" in
      y | Y | yes) ;;
      *)
        echo "Left the daemon running."
        exit 1
        ;;
    esac
  fi
  checkout_paseo daemon stop --home "$DAEMON_HOME"
fi

checkout_paseo daemon start --home "$DAEMON_HOME"
