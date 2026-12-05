#!/usr/bin/env bash
set -euo pipefail

# Protect every container reference and both deployment configurations.
# The allowlist excludes other applications and all data volumes.
python3 - <<'PY'
import json
import pathlib
import subprocess

def docker(*args):
    return subprocess.check_output(['docker', *args], text=True)

protected = set()
for name in ('.env', '.env.previous'):
    path = pathlib.Path('/opt/dsh-market') / name
    if path.exists():
        for line in path.read_text().splitlines():
            if line.startswith(('BACKEND_IMAGE=', 'FRONTEND_IMAGE=')):
                protected.add(line.partition('=')[2].strip().strip('"').strip("'"))

container_ids = docker('ps', '-aq').split()
referenced = set()
if container_ids:
    referenced = {item['Image'] for item in json.loads(docker('inspect', *container_ids))}

for component in ('backend', 'frontend'):
    repository = f'ghcr.io/lizhengyi3003/dsh-market-{component}'
    image_ids = sorted(set(docker('images', '--no-trunc', '--quiet', repository).split()))
    if not image_ids:
        continue
    images = sorted(json.loads(docker('image', 'inspect', *image_ids)), key=lambda item: item['Created'], reverse=True)
    for image in images[3:]:
        if image['Id'] in referenced:
            continue
        tags = image.get('RepoTags') or []
        if any(tag in protected for tag in tags):
            continue
        for tag in tags:
            if tag.startswith(repository + ':'):
                # No --force: Docker remains the final authority on references.
                subprocess.run(['docker', 'image', 'rm', tag], check=True)
PY
