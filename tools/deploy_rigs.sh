#!/usr/bin/env bash
# Deploy the panel to the farm over NetBird: git pull + service restart on each
# rig, then verify /api/version from the Mac (the rig answers on :1337).
# Usage: tools/deploy_rigs.sh [expected-version]
set -u
EXPECT="${1:-}"
RIGS="101 102 103 105 106 107 108 109"
SSH="sshpass -p 1 ssh -o StrictHostKeyChecking=no -o ConnectTimeout=25"
ok=0; bad=0
for h in $RIGS; do
  ip="100.127.0.$h"
  out=$($SSH user@$ip "cd /home/user/hiveos-local && echo 1 | sudo -S sh -c 'git pull --ff-only 2>&1 | tail -2; python3 -m py_compile app.py && systemctl restart hiveos-local.service && echo RESTARTED'" 2>&1 | grep -v "^\[sudo")
  say="rig$h"
  if echo "$out" | grep -q RESTARTED; then
    ver=""
    for i in 1 2 3 4 5 6; do
      sleep 3
      ver=$(curl -s -m 5 -H "Authorization: Bearer 123456" http://$ip:1337/api/version | python3 -c "import sys,json;print(json.load(sys.stdin).get('version',''))" 2>/dev/null)
      [ -n "$ver" ] && break
    done
    if [ -n "$EXPECT" ] && [ "$ver" = "$EXPECT" ]; then echo "OK   $say version=$ver"; ok=$((ok+1))
    elif [ -z "$EXPECT" ] && [ -n "$ver" ]; then echo "OK   $say version=$ver"; ok=$((ok+1))
    else echo "FAIL $say version=${ver:-no-answer}"; bad=$((bad+1)); fi
  else
    echo "FAIL $say: $(echo "$out" | tr '\n' ' ' | head -c 200)"; bad=$((bad+1))
  fi
done
echo "---- $ok ok, $bad failed"
[ "$bad" -eq 0 ]
