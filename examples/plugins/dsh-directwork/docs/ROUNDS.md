# 40-round plan

R01–R05  Audit of existing functionality, plugin SDK and prior work
R06–R10  DirectWork intake + DSH Go auto-conversation
R11–R15  Android online/background execution + heartbeat
R16–R20  Single-phone end-to-end dispatch acceptance
R21–R25  Multi-conversation / multi-agent parallelism
R26–R30  Long tasks, auto-continuation, failure recovery
R31–R35  Multi-phone cluster + stress
R36–R40  Release, install, productization

Each round ends with a durable report in `docs/rounds/Rnn-*.md` and the next
round starts without waiting for the user. A round that cannot proceed is
marked BLOCKED with the exact missing condition, never silently skipped.

## Current round

R06–R10 / R16–R20 merged into one E2E-first wave (2026-12-11): build the real
DirectWork -> online DSH Go loop and accept it on one phone before widening. The
R01-R05 baseline audits are already in `docs/baseline/`; no further audit round
blocks the loop.
