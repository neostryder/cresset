# Shared file handling for the POSIX desktop agent installers.
manifest=.install-manifest

write_config() {
  MACHINE="$machine" URL="$url" TOKEN_KEY="$token_key" SECRET_COMMAND="$secret_command" CONFIG="$1" "$NODE" -e '
    const fs = require("node:fs");
    const e = process.env;
    const config = fs.existsSync(e.CONFIG) ? JSON.parse(fs.readFileSync(e.CONFIG, "utf8")) : {};
    if (e.MACHINE) config.machine = e.MACHINE;
    if (e.URL) config.url = e.URL;
    if (e.TOKEN_KEY) config.token_key = e.TOKEN_KEY;
    if (e.SECRET_COMMAND) config.secret_command = e.SECRET_COMMAND.split(" ").filter(Boolean);
    fs.writeFileSync(e.CONFIG, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  '
}

prepare_secret() {
  if [ ! -f "$1/intake.secret" ]; then
    (umask 077; "$NODE" -e 'process.stdout.write(require("node:crypto").randomBytes(36).toString("base64url"))' > "$1/intake.secret")
  fi
  chmod 600 "$1/intake.secret"
}

cleanup_install() {
  if [ -n "$manifest_stage" ]; then rm -rf "$manifest_stage"; fi
  if [ -n "$stage" ]; then rm -rf "$stage"; fi
}

publish_program() {
  mkdir -p "$PROG_DIR"
  # Keep the manifest rename on the destination filesystem, even with a separate XDG config volume.
  manifest_stage=$(mktemp -d "$PROG_DIR/.cresset-manifest.XXXXXX")
  cp "$stage/$manifest" "$manifest_stage/"
  for file in "$stage"/*.mjs; do mv -f "$file" "$PROG_DIR/"; done
  mv -f "$manifest_stage/$manifest" "$PROG_DIR/"
}

check_agent() {
  CRESSET_AGENT_HOME="$2" "$NODE" "$1/cresset-agent.mjs" --check || die "$check_error"
}

install_agent() {
  check_error="$1"
  config_file="$CONFIG_DIR/config.json"
  first_install=no
  if [ ! -f "$config_file" ]; then
    first_install=yes
    mkdir -p "$CONFIG_DIR" "$PROG_DIR" "$SERVICE_DIR"
    chmod 700 "$CONFIG_DIR"
    [ -n "$machine" ] && [ -n "$url" ] && [ -n "$token_key" ] || die "the first install needs --machine, --url, and --token-key"
    write_config "$config_file"
  fi

  stage=; manifest_stage=
  trap cleanup_install 0
  trap 'exit 1' HUP INT TERM
  stage=$(mktemp -d "${CONFIG_DIR%/*}/.cresset-install.XXXXXX")
  for file in "$SRC"/*.mjs; do
    cp "$file" "$stage/"
    printf '%s\n' "${file##*/}"
  done > "$stage/$manifest"

  if [ "$first_install" = yes ]; then
    publish_program
    if [ ! -f "$CONFIG_DIR/intake.secret" ]; then umask 077; fi
    prepare_secret "$CONFIG_DIR"
    rm -f "$CONFIG_DIR/off"
    check_agent "$PROG_DIR" "$CONFIG_DIR"
  else
    cp "$config_file" "$stage/"
    chmod 600 "$stage/config.json"
    if [ -n "$machine$url$token_key$secret_command" ]; then
      write_config "$stage/config.json"
    fi
    if [ -f "$CONFIG_DIR/intake.secret" ]; then cp "$CONFIG_DIR/intake.secret" "$stage/"; fi
    prepare_secret "$stage"
    check_agent "$stage" "$stage"

    publish_program
    chmod 700 "$CONFIG_DIR"
    if [ -n "$machine$url$token_key$secret_command" ]; then mv -f "$stage/config.json" "$CONFIG_DIR/"; fi
    mkdir -p "$SERVICE_DIR"
    if [ ! -f "$CONFIG_DIR/intake.secret" ]; then
      mv -f "$stage/intake.secret" "$CONFIG_DIR/"
      umask 077
    fi
    chmod 600 "$CONFIG_DIR/intake.secret"
    rm -f "$CONFIG_DIR/off"
  fi
  cleanup_install
  trap - 0 HUP INT TERM
}

remove_owned_file() {
  # Only regular, top-level program files are eligible, even if the manifest was edited.
  case "$1" in
    */*|*\\*|*:*) return ;;
    *.mjs) ;;
    *) return ;;
  esac
  file="$PROG_DIR/$1"
  if [ ! -L "$file" ] && [ -f "$file" ]; then rm -f "$file"; fi
}

uninstall_program() {
  retained=0
  if [ -L "$PROG_DIR" ]; then retained=1; return; fi
  [ -d "$PROG_DIR" ] || return 0
  manifest_file="$PROG_DIR/$manifest"
  if [ ! -L "$manifest_file" ] && [ -f "$manifest_file" ]; then
    while IFS= read -r name || [ -n "$name" ]; do remove_owned_file "$name"; done < "$manifest_file"
    rm -f "$manifest_file"
  elif [ ! -e "$manifest_file" ] && [ ! -L "$manifest_file" ]; then
    for source_file in "$SRC"/*.mjs; do
      if [ -f "$source_file" ]; then remove_owned_file "${source_file##*/}"; fi
    done
  fi
  for entry in "$PROG_DIR"/* "$PROG_DIR"/.[!.]* "$PROG_DIR"/..?*; do
    if [ -e "$entry" ] || [ -L "$entry" ]; then retained=$((retained + 1)); fi
  done
  if [ "$retained" -eq 0 ]; then rmdir "$PROG_DIR"; fi
}

report_retained() {
  if [ "$retained" -gt 0 ]; then printf 'Left %s entries at %s.\n' "$retained" "$PROG_DIR"; fi
}
