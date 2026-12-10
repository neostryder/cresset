#!/bin/sh
# Installs, switches, and removes the Cresset desktop agent on Linux as a systemd user service.
#   sh install-linux.sh install --machine delta --url https://cresset.example.com --token-key CRESSET_AGENT_DELTA_TOKEN [--secret-command "<program> <arg> {key}"]
#   sh install-linux.sh off | on | hold | release | investigations on|off | status | disable | enable | uninstall
# Program files go to ~/.local/share/cresset-agent and the config, spool, and log to ~/.config/cresset-agent ($XDG_CONFIG_HOME when set). Linux has no toast
# support in the agent and no collectors, so it adds the intake, the spool, and the investigation runner. The loopback intake secret is created on first install,
# readable by your account only, and never printed. Installing the unit starts only this agent: no other service is touched.
set -eu

UNIT="cresset-agent.service"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/cresset-agent"
PROG_DIR="$HOME/.local/share/cresset-agent"
UNIT_DIR="$HOME/.config/systemd/user"
UNIT_FILE="$UNIT_DIR/$UNIT"
SRC="$(cd "$(dirname "$0")" && pwd)"

die() { printf 'install-linux: %s\n' "$1" >&2; exit 1; }

cmd="${1:-}"
[ -n "$cmd" ] || die "usage: install-linux.sh install|off|on|hold|release|investigations|status|disable|enable|uninstall"
shift

write_config() {
  MACHINE="$1" URL="$2" TOKEN_KEY="$3" SECRET_COMMAND="$4" CONFIG="$CONFIG_DIR/config.json" node -e '
    const fs = require("node:fs");
    const e = process.env;
    let config = {};
    if (fs.existsSync(e.CONFIG)) config = JSON.parse(fs.readFileSync(e.CONFIG, "utf8"));
    if (e.MACHINE) config.machine = e.MACHINE;
    if (e.URL) config.url = e.URL;
    if (e.TOKEN_KEY) config.token_key = e.TOKEN_KEY;
    if (e.SECRET_COMMAND) config.secret_command = e.SECRET_COMMAND.split(" ").filter(Boolean);
    fs.writeFileSync(e.CONFIG, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  '
}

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
    command -v systemctl >/dev/null 2>&1 || die "systemctl was not found"
    mkdir -p "$CONFIG_DIR" "$PROG_DIR" "$UNIT_DIR"
    chmod 700 "$CONFIG_DIR"
    if [ ! -f "$CONFIG_DIR/config.json" ]; then
      [ -n "$machine" ] && [ -n "$url" ] && [ -n "$token_key" ] || die "the first install needs --machine, --url, and --token-key"
    fi
    if [ -n "$machine$url$token_key$secret_command" ] || [ ! -f "$CONFIG_DIR/config.json" ]; then
      write_config "$machine" "$url" "$token_key" "$secret_command"
    fi
    for file in "$SRC"/*.mjs; do cp "$file" "$PROG_DIR/"; done
    if [ ! -f "$CONFIG_DIR/intake.secret" ]; then
      umask 077
      "$NODE" -e 'process.stdout.write(require("node:crypto").randomBytes(36).toString("base64url"))' > "$CONFIG_DIR/intake.secret"
    fi
    chmod 600 "$CONFIG_DIR/intake.secret"
    rm -f "$CONFIG_DIR/off"
    CRESSET_AGENT_HOME="$CONFIG_DIR" "$NODE" "$PROG_DIR/cresset-agent.mjs" --check || die "the agent could not read its config or token; no service was written"
    cat > "$UNIT_FILE" <<EOF
[Unit]
Description=Cresset desktop agent
After=network-online.target

[Service]
Type=simple
Environment=CRESSET_AGENT_HOME=$CONFIG_DIR
ExecStart=$NODE $PROG_DIR/cresset-agent.mjs
Restart=always
RestartSec=30

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload
    systemctl --user enable "$UNIT" >/dev/null 2>&1
    systemctl --user restart "$UNIT"
    printf 'Installed the user service %s and started it.\n' "$UNIT"
    ;;
  off) mkdir -p "$CONFIG_DIR"; : > "$CONFIG_DIR/off"; echo "The agent stops answering toasts within 30 seconds." ;;
  on) rm -f "$CONFIG_DIR/off"; echo "The off switch is cleared." ;;
  hold) mkdir -p "$CONFIG_DIR"; : > "$CONFIG_DIR/hold"; echo "The agent keeps accepting events into its spool and sends none until you run release." ;;
  release) rm -f "$CONFIG_DIR/hold"; echo "The agent sends its spooled events again, oldest first." ;;
  investigations)
    case "${1:-}" in
      off) mkdir -p "$CONFIG_DIR"; : > "$CONFIG_DIR/no-investigations"; echo "The agent claims no investigation within 60 seconds." ;;
      on) rm -f "$CONFIG_DIR/no-investigations"; echo "The agent claims requested investigations again if a handler is set in config.json." ;;
      *) die "investigations needs on or off" ;;
    esac
    ;;
  disable) systemctl --user disable --now "$UNIT" >/dev/null 2>&1 || true; echo "The service is disabled and the agent is stopped." ;;
  enable) [ -f "$UNIT_FILE" ] || die "no service is installed"; systemctl --user enable --now "$UNIT" >/dev/null 2>&1; echo "The service is enabled and started." ;;
  uninstall)
    systemctl --user disable --now "$UNIT" >/dev/null 2>&1 || true
    rm -f "$UNIT_FILE"
    systemctl --user daemon-reload
    rm -rf "$PROG_DIR"
    echo "Removed the service and the program files. The config, spool, and log in $CONFIG_DIR were kept."
    ;;
  status)
    echo "systemd: $(systemctl --user is-active "$UNIT" 2>/dev/null || true)"
    for name in off hold no-investigations; do [ -f "$CONFIG_DIR/$name" ] && echo "switch set: $name" || true; done
    if [ -f "$PROG_DIR/cresset-agent.mjs" ]; then
      CRESSET_AGENT_HOME="$CONFIG_DIR" node "$PROG_DIR/cresset-agent.mjs" --check || true
      CRESSET_AGENT_HOME="$CONFIG_DIR" node "$PROG_DIR/cresset-agent.mjs" spool || true
    fi
    ;;
  *) die "unknown command $cmd" ;;
esac
