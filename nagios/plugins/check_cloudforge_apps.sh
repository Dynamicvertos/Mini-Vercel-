#!/bin/bash
set -u
files=(/etc/nginx/cloudforge.d/*.conf)
if [ ! -e "${files[0]}" ]; then
  echo "OK: 0 deployed apps configured yet | apps_total=0 apps_ok=0 apps_fail=0"
  exit 0
fi
ok=0; bad=0; msg=''
for f in "${files[@]}"; do
  host=$(grep -m1 'server_name ' "$f" | sed 's/.*server_name //;s/;//' | xargs)
  slug=$(basename "$f" .conf)
  out=$(curl -s -o /dev/null -w '%{http_code} %{time_total}' --max-time 3 -H "Host: $host" http://127.0.0.1:80/ || echo "000 0")
  code="${out%% *}"
  tsec="${out##* }"
  if [ "$code" = '200' ] || [ "$code" = '301' ] || [ "$code" = '302' ]; then
    ok=$((ok+1)); msg="$msg $slug:HTTP$code(${tsec}s)"
  else
    bad=$((bad+1)); msg="$msg $slug:HTTP$code(${tsec}s)"
  fi
done
total=$((ok+bad))
perf="| apps_total=${total} apps_ok=${ok} apps_fail=${bad}"
if [ $bad -gt 0 ]; then
  echo "CRITICAL: $bad/$total app(s) failing ($msg ) $perf"
  exit 2
fi
echo "OK: $ok/$total app(s) healthy ($msg ) $perf"
exit 0
