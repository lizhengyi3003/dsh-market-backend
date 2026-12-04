#!/usr/bin/env bash
set -euo pipefail
cd /opt/dsh-market
component=${1:?component required}
revision=${2:?revision required}
[[ "$component" =~ ^(frontend|backend)$ && "$revision" =~ ^[a-f0-9]{40}$ ]]
exec 9>/opt/dsh-market/.deploy.lock
flock -w 600 9
image="ghcr.io/lizhengyi3003/dsh-market-${component}:${revision}"
docker pull "$image"
if [[ "$component" == backend ]]; then /opt/dsh-market/backup.sh; fi
cp .env .env.previous
python3 - "$component" "$image" <<'PY'
import pathlib,sys
p=pathlib.Path('.env');lines=p.read_text().splitlines()
key='FRONTEND_IMAGE' if sys.argv[1]=='frontend' else 'BACKEND_IMAGE'
lines=[x for x in lines if not x.startswith(key+'=')]
lines.append(key+'='+sys.argv[2]);p.write_text('\n'.join(lines)+'\n')
PY
if [[ "$component" == backend ]]; then
  if ! docker compose --profile maintenance run --rm migrate; then cp .env.previous .env; exit 1; fi
fi
if [[ "$component" == frontend ]]; then services=(web); else services=(api worker web); fi
if ! docker compose up -d --wait --wait-timeout 180 "${services[@]}"; then
  cp .env.previous .env
  docker compose up -d --wait --wait-timeout 180 "${services[@]}"
  echo 'Deployment failed; application images were rolled back. Database migrations are not reversed.' >&2
  exit 1
fi
curl --fail --retry 5 --retry-delay 2 http://127.0.0.1:4310/readyz
printf '%s %s %s\n' "$(date -u +%FT%TZ)" "$component" "$revision" >> deployments.log
