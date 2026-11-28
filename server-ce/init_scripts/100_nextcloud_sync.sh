#!/bin/bash
set -eu
down=/etc/service/nextcloud-sync-overleaf/down
integration=${NEXTCLOUD_SYNC_ENABLED:-false}
if [[ ${integration,,} == true ]]; then
  rm -f "$down"
else
  touch "$down"
fi
