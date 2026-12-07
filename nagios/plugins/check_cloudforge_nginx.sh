#!/bin/bash
set -u
log_file="/var/log/nginx/cloudforge_access.log"
if [ ! -r "$log_file" ]; then
  echo "WARNING: Cannot read $log_file"
  exit 1
fi
counts=$(tail -n 200 "$log_file" | awk -F'|' '{
  code=$3;
  if (code ~ /^[23]/) ok++;
  else if (code ~ /^4/) w4++;
  else if (code ~ /^5/) e5++;
}
END { printf "%d %d %d %d\n", NR, ok+0, w4+0, e5+0 }')
read total ok400 c400 c500 <<< "$counts"
perf="| req_sample=${total} req_2xx3xx=${ok400} req_4xx=${c400} req_5xx=${c500};5;15"
if [ "$c500" -ge 15 ]; then
  echo "CRITICAL: $c500 HTTP 5xx errors in last $total reqs (2xx/3xx=$ok400, 4xx=$c400) $perf"
  exit 2
elif [ "$c500" -ge 5 ]; then
  echo "WARNING: $c500 HTTP 5xx errors in last $total reqs (2xx/3xx=$ok400, 4xx=$c400) $perf"
  exit 1
fi
echo "OK: $c500 5xx errors in last $total reqs (2xx/3xx=$ok400, 4xx=$c400) $perf"
exit 0
