#!/bin/bash
set -u
slug="${1:-}"
if [ -z "$slug" ]; then
  echo "UNKNOWN: Missing app slug"
  exit 3
fi
conf="/etc/nginx/cloudforge.d/${slug}.conf"
if [ ! -f "$conf" ]; then
  echo "CRITICAL: $slug has no Nginx config ($conf missing)"
  exit 2
fi
host=$(grep -m1 'server_name ' "$conf" | sed 's/.*server_name //;s/;//' | xargs)
ports=$(grep -oE '127\.0\.0\.1:[0-9]+' "$conf" | tr '\n' '|' | sed 's/|$//')

out=$(curl -s -o /dev/null -w '%{http_code} %{time_total}' --max-time 3 -H "Host: $host" http://127.0.0.1:80/ || echo "000 0")
code="${out%% *}"
tsec="${out##* }"

c_up=$(docker ps --filter "label=cloudforge.app=${slug}" --filter "status=running" -q 2>/dev/null | wc -l | xargs)
c_all=$(docker ps -a --filter "label=cloudforge.app=${slug}" -q 2>/dev/null | wc -l | xargs)

log_file="/var/log/nginx/cloudforge_access.log"
read req_tot req_23 req_4 req_5 <<< "$(awk -F'|' -v h="$host" -v ps="$ports" '
  BEGIN { t=0; ok=0; w4=0; e5=0; }
  {
    matched = ($6 == h);
    if (!matched && ps != "" && $5 ~ ("^(" ps ")$")) matched = 1;
    if (matched) {
      t++;
      if ($3 ~ /^[23]/) ok++;
      else if ($3 ~ /^4/) w4++;
      else if ($3 ~ /^5/) e5++;
    }
  }
  END { printf "%d %d %d %d\n", t, ok, w4, e5 }
' "$log_file" 2>/dev/null || echo "0 0 0 0")"

perf="| http_code=${code} latency_s=${tsec} replicas_up=${c_up} reqs_total=${req_tot} reqs_2xx3xx=${req_23} reqs_4xx=${req_4} reqs_5xx=${req_5}"
summary="replicas=${c_up}/${c_all}, traffic=${req_tot} reqs (2xx/3xx=${req_23}, 4xx=${req_4}, 5xx=${req_5})"

if [ "$code" != "200" ] && [ "$code" != "301" ] && [ "$code" != "302" ]; then
  echo "CRITICAL: $slug HTTP$code (${tsec}s) — $summary $perf"
  exit 2
fi
if [ "${c_up:-0}" -eq 0 ]; then
  echo "WARNING: $slug HTTP$code (0 running containers) — $summary $perf"
  exit 1
fi
echo "OK: $slug HTTP$code (${tsec}s) — $summary $perf"
exit 0
