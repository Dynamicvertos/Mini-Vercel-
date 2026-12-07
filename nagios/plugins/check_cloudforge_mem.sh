#!/bin/bash
set -eu
read total_kb avail_kb < <(awk '/MemTotal:/ {t=$2} /MemAvailable:/ {a=$2} END {print t, a}' /proc/meminfo)
total_mb=$((total_kb / 1024))
avail_mb=$((avail_kb / 1024))
used_mb=$((total_mb - avail_mb))
used_pct=$((used_mb * 100 / total_mb))
free_pct=$((100 - used_pct))
perf="| mem_used_mb=${used_mb}MB mem_avail_mb=${avail_mb}MB mem_used_pct=${used_pct}%;80;90"
if [ "$used_pct" -ge 90 ]; then
  echo "CRITICAL: RAM ${used_mb}/${total_mb}MB used (${used_pct}% used, ${free_pct}% free) $perf"
  exit 2
elif [ "$used_pct" -ge 80 ]; then
  echo "WARNING: RAM ${used_mb}/${total_mb}MB used (${used_pct}% used, ${free_pct}% free) $perf"
  exit 1
fi
echo "OK: RAM ${avail_mb}/${total_mb}MB available (${used_pct}% used, ${free_pct}% free) $perf"
exit 0
