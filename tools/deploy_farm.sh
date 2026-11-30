#!/usr/bin/env bash
# Deploy the panel to EVERY rig in the farm and verify the version.
#
# The farm is not uniform (see AGENTS.md):
#   - git rigs: clone at /home/user/hiveos-local -> "sudo git pull --ff-only"
#   - tarball rigs: install at /root/hiveos-local, unit runs as root, no git,
#     Mac has no key auth to root -> rsync with --rsync-path='sudo rsync'
#   - RIG4: no NetBird, LAN 192.168.1.104 only -> two hops through RIG1
#
# Usage: tools/deploy_farm.sh [expected-version]
set -u
EXPECT="${1:-}"
NETBIRD=100.127.0.
GIT_RIGS="101 105 109"
ROOT_RIGS="102 106 107 108"
RIG4_LAN=192.168.1.104
SSH="sshpass -p 1 ssh -o StrictHostKeyChecking=no -o ConnectTimeout=25"
KEY="Authorization: Bearer 123456"
RSYNC_EXCLUDES=(--exclude .git --exclude __pycache__ --exclude '*.pyc' --exclude .env
                --exclude .venv --exclude '*.log' --exclude blackbox/*.json)
ok=0; bad=0

say() { printf '%-28s %s\n' "$1" "$2"; }

version_of() { # $1=host reachable from the Mac
  for _ in 1 2 3 4 5 6; do
    sleep 3
    v=$(curl -s -m 5 -H "$KEY" "http://$1:1337/api/version" \
        | python3 -c "import sys,json;print(json.load(sys.stdin).get('version',''))" 2>/dev/null)
    [ -n "$v" ] && break
  done
  printf '%s' "${v:-no-answer}"
}

verdict() { # $1=label $2=version $3=extra
  if [ -n "$EXPECT" ] && [ "$2" = "$EXPECT" ]; then say "$1" "OK version=$2"; ok=$((ok+1))
  elif [ -z "$EXPECT" ] && [ -n "$2" ] && [ "$2" != "no-answer" ]; then say "$1" "OK version=$2"; ok=$((ok+1))
  else say "$1" "FAIL version=${2:-no-answer} $3"; bad=$((bad+1)); fi
}

deploy_git_rig() { # $1=last octet
  local ip="$NETBIRD$1"
  local out
  out=$($SSH user@$ip "cd /home/user/hiveos-local && echo 1 | sudo -S sh -c 'git pull --ff-only 2>&1 | tail -1; python3 -m py_compile app.py && systemctl restart hiveos-local.service && echo RESTARTED'" 2>&1 | grep -v '^\[sudo')
  if echo "$out" | grep -q RESTARTED; then verdict "RIG$1 (git)" "$(version_of $ip)"
  else verdict "RIG$1 (git)" "" "$(echo "$out" | tr '\n' ' ' | head -c 160)"; fi
}

deploy_root_rig() { # $1=last octet
  local ip="$NETBIRD$1"
  local out
  rsync -az "${RSYNC_EXCLUDES[@]}" -e "sshpass -p 1 ssh -o StrictHostKeyChecking=no" \
      --rsync-path='sudo rsync' app.py static templates fleet-manager tools \
      version.txt requirements.txt install.sh README.md tests \
      user@$ip:/root/hiveos-local/ >/dev/null 2>&1
  out=$($SSH user@$ip "echo 1 | sudo -S sh -c 'cd /root/hiveos-local && python3 -m py_compile app.py && systemctl restart hiveos-local.service && echo RESTARTED'" 2>&1 | grep -v '^\[sudo')
  if echo "$out" | grep -q RESTARTED; then verdict "RIG$1 (root)" "$(version_of $ip)"
  else verdict "RIG$1 (root)" "" "$(echo "$out" | tr '\n' ' ' | head -c 160)"; fi
}

# RIG4: stage on RIG1, then hop (the Mac cannot reach the LAN address)
deploy_rig4() {
  local out
  rsync -az "${RSYNC_EXCLUDES[@]}" -e "sshpass -p 1 ssh -o StrictHostKeyChecking=no" \
      app.py static templates fleet-manager tools version.txt requirements.txt \
      install.sh README.md tests user@${NETBIRD}101:/tmp/hive-deploy/ >/dev/null 2>&1
  out=$($SSH user@${NETBIRD}101 "sshpass -p 1 rsync -az -e 'sshpass -p 1 ssh -o StrictHostKeyChecking=no' /tmp/hive-deploy/ user@$RIG4_LAN:/home/user/hiveos-local/ && sshpass -p 1 ssh -o StrictHostKeyChecking=no user@$RIG4_LAN \"echo 1 | sudo -S sh -c 'cd /home/user/hiveos-local && python3 -m py_compile app.py && systemctl restart hiveos-local.service && echo RESTARTED'\"" 2>&1)
  if echo "$out" | grep -q RESTARTED; then
    v=$($SSH user@${NETBIRD}101 "curl -s -m 6 -H '$KEY' http://$RIG4_LAN:1337/api/version" \
        | python3 -c "import sys,json;print(json.load(sys.stdin).get('version',''))" 2>/dev/null)
    verdict "RIG4 (via RIG1)" "${v:-no-answer}"
  else verdict "RIG4 (via RIG1)" "" "$(echo "$out" | tr '\n' ' ' | head -c 160)"; fi
}

# RIG4 hops through RIG1, so it goes first - RIG1 restarts with the rest
deploy_rig4
for h in $GIT_RIGS; do deploy_git_rig $h & done
for h in $ROOT_RIGS; do deploy_root_rig $h & done
wait

echo "---- $ok ok, $bad failed"
[ "$bad" -eq 0 ]
