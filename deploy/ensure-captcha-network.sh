#!/usr/bin/env bash
set -euo pipefail

# Reuses the existing Go captcha container without renaming, restarting, or
# exposing it. Run once on the production host before the first DSH release.
network_name=${DSH_CAPTCHA_NETWORK:-dsh-market-captcha}
container_name=${GO_CAPTCHA_CONTAINER:-race3-production-go-captcha-service-1}
alias_name=${DSH_CAPTCHA_ALIAS:-dsh-common-captcha-client}

if ! docker network inspect "$network_name" >/dev/null 2>&1; then
  docker network create --driver bridge "$network_name" >/dev/null
fi

if ! docker inspect -f '{{json .NetworkSettings.Networks}}' "$container_name" |
  grep -q "\"$network_name\""; then
  docker network connect --alias "$alias_name" "$network_name" "$container_name"
fi

docker network inspect "$network_name" --format '{{range .Containers}}{{.Name}}{{"\n"}}{{end}}'
