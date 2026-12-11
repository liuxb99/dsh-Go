#!/bin/bash
# Simulated long-running engine-side worker with a durable checkpoint.
# Usage: checkpoint-job.sh <checkpoint> <log> [start]
CK="${1:?checkpoint}"; LOG="${2:?log}"; i="${3:-0}"
echo "$(date -Is) JOB start pid=$$ from=$i" >> "$LOG"
while true; do
  i=$((i+1))
  echo "$i $(date -Is)" > "$CK"        # atomic-ish checkpoint
  echo "$(date -Is) step=$i" >> "$LOG"
  sleep 1
done
