#!/bin/bash
# Bounded heartbeat probe: append a timestamped tick every 2s.
# Usage: heartbeat.sh <logfile> <duration_seconds> [interval_seconds]
LOG="${1:?logfile required}"
DUR="${2:-120}"
IV="${3:-2}"
END=$(( $(date +%s) + DUR ))
i=0
echo "$(date -Is) START pid=$$ dur=${DUR}s interval=${IV}s" >> "$LOG"
while [ "$(date +%s)" -lt "$END" ]; do
  i=$((i+1))
  echo "$(date -Is) tick=$i" >> "$LOG"
  sleep "$IV"
done
echo "$(date -Is) END ticks=$i" >> "$LOG"
