#!/bin/sh
# Cresset client kit, shell wrapper: runs the Python or Node edition that sits beside this file.
# Same arguments and exit codes as cresset_notify.py. Set CRESSET_CLIENT=python or node to force one.
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
pick=${CRESSET_CLIENT:-}
if [ "$pick" != node ]; then
  for py in python3 python; do
    if command -v "$py" >/dev/null 2>&1 && [ -f "$here/cresset_notify.py" ]; then
      exec "$py" "$here/cresset_notify.py" "$@"
    fi
  done
fi
if command -v node >/dev/null 2>&1 && [ -f "$here/cresset-notify.mjs" ]; then
  exec node "$here/cresset-notify.mjs" "$@"
fi
echo "The notification client needs Python or Node." >&2
exit 2
