#!/usr/bin/env bash
# Read-only OC / power health probe for every rig in the farm.
#
# Prints, per rig: the panel version, the OC keys that hive's nvidia-oc
# actually applies, what the cards report (limit / draw / max limit / clocks),
# and the running miner. "power.limit = [N/A]" means the card refuses
# nvidia-smi -pl (laptop GPUs) - a power limit in the form is a no-op there.
#
# Usage: tools/oc_fleet_check.sh [last-octet ...]     (default: all rigs)
set -u
NETBIRD=100.127.0.
OCTETS="${*:-101 102 103 104 105 106 107 108}"
RIG4_LAN=192.168.1.104
SSH="sshpass -p 1 ssh -n -o StrictHostKeyChecking=no -o ConnectTimeout=20"
KEY='Authorization: Bearer 123456'

probe() {
  cat <<'PROBE'
CONF=/hive-config/nvidia-oc.conf
[ -f "$CONF" ] || CONF=/root/hiveos-local-config/nvidia-oc.conf
echo "  conf: $CONF"
grep -E '^(LCLOCK|LMEM|CLOCK|MEM|PLIMIT|FAN|POWERMIZER|FORCESTATE|LOGO_BRIGHTNESS)=' "$CONF" 2>/dev/null | sed 's/^/  /' || echo "  (no nvidia-oc.conf)"
nvidia-smi --query-gpu=index,name,power.limit,power.draw,power.max_limit,clocks.sm,temperature.gpu --format=csv,noheader | sed 's/^/  smi: /'
miner=$(pgrep -af 'l2bin|t-rex|nbminer|bzminer|easy21|miner' | grep -v pgrep | head -1)
echo "  miner: ${miner:-NONE RUNNING}"
PROBE
}

for oct in $OCTETS; do
  ip="$NETBIRD$oct"
  echo "===== RIG$oct ($ip) ====="
  if [ "$oct" = "104" ]; then
    # RIG4 has no NetBird address, so its panel is asked through RIG1's LAN
    ver=$($SSH user@$NETBIRD"101" "curl -s -m 8 -H '$KEY' http://$RIG4_LAN:1337/api/version" 2>/dev/null \
          | python3 -c "import sys,json;print(json.load(sys.stdin).get('version',''))" 2>/dev/null)
  else
    ver=$($SSH user@$ip "curl -s -m 8 -H '$KEY' http://127.0.0.1:1337/api/version" 2>/dev/null \
          | python3 -c "import sys,json;print(json.load(sys.stdin).get('version',''))" 2>/dev/null)
  fi
  echo "  panel: ${ver:-NO ANSWER}"
  # The probe travels base64-encoded: sudo -S eats the first stdin line as the
  # password, so a heredoc piped into `bash -s` never reaches bash.
  body=$(probe | base64 | tr -d '\n')
  run="echo 1 | sudo -S bash -c 'echo $body | base64 -d | bash'"
  if [ "$oct" = "104" ]; then
    # LAN only: RIG1 is the jump host (the Mac cannot reach the LAN address)
    $SSH user@$NETBIRD"101" "sshpass -p 1 ssh -o StrictHostKeyChecking=no user@$RIG4_LAN \"$run\"" 2>/dev/null
  else
    $SSH user@$ip "$run" 2>/dev/null | grep -v '^\[sudo'
  fi
done
