#!/bin/bash
# Samples the engine process cgroup every 10s, recording Android's scheduling
# class for the app process (top-app / foreground / background / frozen).
LOG="${1:?log}"; DUR="${2:-300}"; PID="${3:-9992}"
END=$(( $(date +%s) + DUR ))
while [ "$(date +%s)" -lt "$END" ]; do
  st=$(awk '/^State:/{print $2}' /proc/$PID/status 2>/dev/null)
  cpu=$(awk -F: '$1=="2"{print $3}' /proc/$PID/cgroup 2>/dev/null)
  cpuset=$(awk -F: '$1=="4"{print $3}' /proc/$PID/cgroup 2>/dev/null)
  frz=$(awk -F: '$1=="5"{print $3}' /proc/$PID/cgroup 2>/dev/null)
  echo "$(date -Is) state=${st:-gone} cpu=${cpu:-?} cpuset=${cpuset:-?} freezer=${frz:-?} oom_adj=$(cat /proc/$PID/oom_score_adj 2>/dev/null)" >> "$LOG"
  sleep 10
done
