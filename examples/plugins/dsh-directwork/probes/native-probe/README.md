# native-probe

Minimal Cordis plugin that proves the `dsh-directwork` integration surface:

- declares one dsh-go `composer.strip` (+ panel) in `package.json#dshGo`
- `inject = ['agents', 'agentTeams', 'sessions', 'tools']`
- creates a root Session with `meta.cwd` and a pinned model (`agentOptions`)
- registers one tiny tool through `defineTool`
- registers the strip only inside `ctx.inject(['dshGo'])`

## Run the offline proof

```sh
cd probes/native-probe
node --test
```

`lib/probe.js` has no DSH imports, so the suite runs with stub services and no
network/model. `lib/index.js` is the host entry and needs the DSH packages.

## What is proven and what is not

Proven offline: session options (`meta.cwd` absolute, pinned provider/model),
prompt source kind, tool registration/execute, strip text limit, team task call.
Proven by loading `lib/index.js` against the installed `/opt/dsh` packages with a
stub context: `defineTool` accepts the tool schema and the strip handler emits.

NOT tested: running inside the live dsh-go app (no dsh-go bridge in this
profile), and real model execution.

## Install (not done here)

The probe is not installed into the live profile. To try it on a dsh-go host:

```sh
dsh plugin --profile web add "$PWD"
```

`cordis.patch.yml` ships `spawn: false`, so nothing spawns until it is enabled.
