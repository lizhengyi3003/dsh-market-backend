#!/usr/bin/env bash
set -euo pipefail
read -r verb component revision extra <<< "${SSH_ORIGINAL_COMMAND:-}"
if [[ "$verb" != deploy || -n "${extra:-}" || ! "$component" =~ ^(frontend|backend)$ || ! "$revision" =~ ^[a-f0-9]{40}$ ]]; then
  echo 'Only deploy frontend|backend <40-character-sha> is allowed.' >&2
  exit 64
fi
exec /opt/dsh-market/release.sh "$component" "$revision"
