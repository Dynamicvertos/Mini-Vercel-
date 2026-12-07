#!/bin/bash
set -u
units=(nginx docker cloudforge-api nagios4 apache2)
ok=0; bad=0; down=""
for u in "${units[@]}"; do
  if systemctl is-active --quiet "$u"; then
    ok=$((ok+1))
  else
    bad=$((bad+1))
    down="$down $u"
  fi
done
perf="| daemons_active=${ok} daemons_down=${bad}"
if [ $bad -gt 0 ]; then
  echo "CRITICAL: Daemon(s) inactive:$down ($ok/${#units[@]} active) $perf"
  exit 2
fi
echo "OK: All ${#units[@]} core daemons active (nginx, docker, cloudforge-api, nagios4, apache2) $perf"
exit 0
