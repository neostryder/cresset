#!/bin/sh
# Installs, switches, and removes the Cresset desktop agent on macOS as a per-user LaunchAgent.
#   sh install-macos.sh install --machine charlie --url https://cresset.example.com --token-key CRESSET_AGENT_CHARLIE_TOKEN [--secret-command "<program> <arg> {key}"]
#   sh install-macos.sh off | on | hold | release | investigations on|off | status | disable | enable | uninstall
# Files go to ~/Library/Application Support/cresset-agent. The agent has no collectors on macOS (they read Windows sources). The loopback intake secret is
# created on first install, readable by your account only, and never printed. Installing a LaunchAgent starts only this agent: no other service is touched.
set -eu

LABEL="net.cresset.agent"
HOME_DIR="$HOME/Library/Application Support/cresset-agent"
PROG_DIR="$HOME_DIR"
CONFIG_DIR="$HOME_DIR"
SERVICE_DIR="$HOME/Library/LaunchAgents"
PLIST="$SERVICE_DIR/$LABEL.plist"
SRC="$(cd "$(dirname "$0")" && pwd)"
UID_NUM="$(id -u)"

die() { printf 'install-macos: %s\n' "$1" >&2; exit 1; }
. "$SRC/install-common.sh"

stop_agent() { launchctl bootout "gui/$UID_NUM/$LABEL" >/dev/null 2>&1 || true; }
start_agent() { launchctl bootstrap "gui/$UID_NUM" "$PLIST"; }

cmd="${1:-}"
[ -n "$cmd" ] || die "usage: install-macos.sh install|off|on|hold|release|investigations|status|disable|enable|uninstall"
shift

case "$cmd" in
  install)
    machine=""; url=""; token_key=""; secret_command=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --machine) machine="${2:-}"; shift 2 ;;
        --url) url="${2:-}"; shift 2 ;;
        --token-key) token_key="${2:-}"; shift 2 ;;
        --secret-command) secret_command="${2:-}"; shift 2 ;;
        *) die "unknown option $1" ;;
      esac
    done
    command -v node >/dev/null 2>&1 || die "node was not found on PATH"
    NODE="$(command -v node)"
    install_agent "the agent could not read its config or token; no LaunchAgent was written"
    cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$NODE</string><string>$HOME_DIR/cresset-agent.mjs</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>CRESSET_AGENT_HOME</key><string>$HOME_DIR</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>$HOME_DIR/launchd.out.log</string>
  <key>StandardErrorPath</key><string>$HOME_DIR/launchd.err.log</string>
</dict>
</plist>
EOF
    chmod 644 "$PLIST"
    stop_agent
    start_agent
    printf 'Installed the LaunchAgent %s and started it.\n' "$LABEL"
    ;;
  off) mkdir -p "$HOME_DIR"; : > "$HOME_DIR/off"; echo "The agent stops showing notifications within 30 seconds." ;;
  on) rm -f "$HOME_DIR/off"; echo "The agent shows notifications again within 30 seconds." ;;
  hold) mkdir -p "$HOME_DIR"; : > "$HOME_DIR/hold"; echo "The agent keeps accepting events into its spool and sends none until you run release." ;;
  release) rm -f "$HOME_DIR/hold"; echo "The agent sends its spooled events again, oldest first." ;;
  investigations)
    case "${1:-}" in
      off) mkdir -p "$HOME_DIR"; : > "$HOME_DIR/no-investigations"; echo "The agent claims no investigation within 60 seconds." ;;
      on) rm -f "$HOME_DIR/no-investigations"; echo "The agent claims requested investigations again if a handler is set in config.json." ;;
      *) die "investigations needs on or off" ;;
    esac
    ;;
  disable) stop_agent; launchctl disable "gui/$UID_NUM/$LABEL" >/dev/null 2>&1 || true; echo "The LaunchAgent is disabled and the agent is stopped." ;;
  enable) launchctl enable "gui/$UID_NUM/$LABEL" >/dev/null 2>&1 || true; [ -f "$PLIST" ] || die "no LaunchAgent is installed"; stop_agent; start_agent; echo "The LaunchAgent is enabled and started." ;;
  uninstall)
    stop_agent
    rm -f "$PLIST"
    uninstall_program
    echo "Removed the LaunchAgent and the program files. The config, spool, and log in $HOME_DIR were kept."
    report_retained
    ;;
  status)
    if launchctl print "gui/$UID_NUM/$LABEL" >/dev/null 2>&1; then echo "launchd: loaded"; else echo "launchd: not loaded"; fi
    for name in off hold no-investigations; do [ -f "$HOME_DIR/$name" ] && echo "switch set: $name" || true; done
    if [ -f "$HOME_DIR/cresset-agent.mjs" ]; then
      CRESSET_AGENT_HOME="$HOME_DIR" node "$HOME_DIR/cresset-agent.mjs" --check || true
      CRESSET_AGENT_HOME="$HOME_DIR" node "$HOME_DIR/cresset-agent.mjs" spool || true
    fi
    ;;
  *) die "unknown command $cmd" ;;
esac
