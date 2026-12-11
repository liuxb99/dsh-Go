#!/bin/bash
# Recovery: resume from the last durable checkpoint after a crash.
CK="${1:?checkpoint}"; LOG="${2:?log}"
last=$(awk '{print $1}' "$CK" 2>/dev/null); last=${last:-0}
echo "$(date -Is) RECOVERY read checkpoint=$last, resuming at $((last+1))" >> "$LOG"
exec "$(dirname "$0")/checkpoint-job.sh" "$CK" "$LOG" "$last"
