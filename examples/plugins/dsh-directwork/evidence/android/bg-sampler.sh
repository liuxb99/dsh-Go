#!/bin/bash
# Samples engine process state + heartbeat tail every 5s.
# Runs inside the same proot/cgroup as the engine: a freeze of the app's cgroup
# shows up as a timestamp gap here AND in the heartbeat log.
LOG="${1:?logfile}"; DUR="${2:-240}"
ENGINE_PID="${ENGINE_PID:-9992}"
END=$(( $(date +%s) + DUR ))
echo "$(date -Is) SAMPLER START pid=$$ engine_pid=$ENGINE_PID" >> "$LOG"
while [ "$(date +%s)" -lt "$END" ]; do
  st=$(awk '/^State:/{print $2}' /proc/$ENGINE_PID/status 2>/dev/null)
  cg=$(head -1 /proc/$ENGINE_PID/cgroup 2>/dev/null)
  oom=$(cat /proc/$ENGINE_PID/oom_score_adj 2>/dev/null)
  hb=$(tail -1 evidence/android/heartbeat-background.log 2>/dev/null)
  echo "$(date -Is) engine_state=${st:-gone} oom=${oom:-?} cgroup=${cg:-?} hb=[${hb}]" >> "$LOG"
  sleep 5
done
echo "$(date -Is) SAMPLER END" >> "$LOG"
