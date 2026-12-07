#!/bin/bash
set -u
if ! ps_out=$(docker ps -a --filter label=cloudforge.app --format '{{.Names}}|{{.State}}|{{.Status}}' 2>&1); then
  echo "CRITICAL: Docker daemon unreachable ($ps_out)"
  exit 2
fi
if [ -z "$ps_out" ]; then
  all_cnt=$(docker ps -q 2>/dev/null | wc -l)
  echo "OK: 0 CloudForge app containers active (host running=$all_cnt) | containers_running=0 containers_failed=0"
  exit 0
fi
ok=0; bad=0; names=""
while IFS='|' read -r name state status; do
  [ -z "$name" ] && continue
  if [ "$state" = "running" ]; then
    ok=$((ok+1))
    names="$names $name"
  else
    bad=$((bad+1))
    names="$names $name($state)"
  fi
done <<< "$ps_out"
img_cnt=$(docker images -q 2>/dev/null | sort -u | wc -l)
perf="| containers_running=${ok} containers_failed=${bad} docker_images=${img_cnt}"
if [ $bad -gt 0 ]; then
  echo "WARNING: $ok running, $bad stopped/unhealthy ($names ) $perf"
  exit 1
fi
echo "OK: $ok container(s) running ($names ), $img_cnt image(s) $perf"
exit 0
