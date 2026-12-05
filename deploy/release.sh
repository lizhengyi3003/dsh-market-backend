#!/usr/bin/env bash
set -euo pipefail
cd /opt/dsh-market
component=${1:?component required}
revision=${2:?revision required}
[[ "$component" =~ ^(frontend|backend)$ && "$revision" =~ ^[a-f0-9]{40}$ ]]
image="ghcr.io/lizhengyi3003/dsh-market-${component}:${revision}"
exec 9>/opt/dsh-market/.deploy.lock
flock -w 600 9
available_kib=$(df -Pk /opt/dsh-market | awk 'NR==2 {print $4}')
if (( available_kib < 3 * 1024 * 1024 )); then
  echo 'Deployment needs at least 3 GiB free space; inspect project image retention first.' >&2
  exit 1
fi
docker pull "$image"
verify_endpoints() {
  local base=$1 path
  for path in / /healthz /readyz '/api/v1/plugins?page_size=1' /marketplace.json; do
    curl --fail --silent --show-error --max-time 12 --retry 3 --retry-delay 2 \
      --retry-all-errors --output /dev/null "$base$path" || return 1
  done
}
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
  if ! docker compose --profile maintenance run --rm --no-deps migrate; then cp .env.previous .env; exit 1; fi
fi
if [[ "$component" == frontend ]]; then services=(web); else services=(api worker web); fi
if ! docker compose up -d --no-deps --force-recreate --wait --wait-timeout 180 "${services[@]}" ||
   ! verify_endpoints http://127.0.0.1:4310; then
  cp .env.previous .env
  docker compose up -d --no-deps --force-recreate --wait --wait-timeout 180 "${services[@]}"
  echo 'Deployment failed; application images were rolled back. Database migrations are not reversed.' >&2
  exit 1
fi
printf '%s %s %s\n' "$(date -u +%FT%TZ)" "$component" "$revision" >> deployments.log
verify_endpoints https://dsh-market.feichuan.ltd
echo 'Origin and public HTTPS endpoints verified.'
if [[ -x /opt/dsh-market/prune-project-images.sh ]]; then
  /opt/dsh-market/prune-project-images.sh || echo 'Project image retention needs inspection.' >&2
fi
