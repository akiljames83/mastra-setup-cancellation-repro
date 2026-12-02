# Mastra setup cancellation reproduction

This standalone project demonstrates missing observer cleanup when a client disconnects during initial history loading through Mastra's native HTTP thread-subscription endpoint and official Hono adapter.

## Expected and actual behavior

Expected: an HTTP disconnect during setup detaches the observer's PubSub listeners and settles pending subscription setup without waiting for history loading to finish. Durable execution should remain independent of observer cancellation.

Actual: one second after the server receives the disconnect, setup remains pending and both tracked thread-stream PubSub listeners remain attached while history loading is blocked. The control disconnects after setup and removes both listeners.

Identical results were verified with these configurations:

| Configuration | @mastra/core | @mastra/server | @mastra/hono |
| --- | --- | --- | --- |
| Root project | 1.87.0 | 1.87.0 | 1.7.29 |
| `core-1.83.0/` | 1.83.0 | 1.78.0 | 1.7.20 |

The reproduction script and other direct dependency pins are identical. The older directory preserves its own lockfile and captured output.

## Install and reproduce

Use Node.js 22.23.4 and npm 10.9.9. From the repository root:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run repro
```

No build step, credentials, Redis, Docker or external database is required. The model is mocked and never invoked; storage is `InMemoryStore`, and transport is `EventEmitterPubSub`. The script starts a real HTTP server on an automatically assigned loopback port and closes it after testing.

`npm run repro` triggers the issue at runtime. It calls the native `POST /api/agents/repro-agent/threads/subscribe` route with `withInitialHistory: true`, then aborts the actual HTTP request after history loading begins. The server request's abort signal confirms the disconnect arrived.

The script deliberately gates `memory.recall()`, counts PubSub callbacks while forwarding real subscribe/unsubscribe calls, and observes subscription setup settlement. Native setup and HTTP cleanup are unchanged. Cleanup releases the history gate, unsubscribes and closes the server and Mastra instances.

Expected observed output on affected versions:

```json
{"case":"disconnect-after-setup","serverSawDisconnect":true,"setupSettled":true,"listenersBeforeDisconnect":2,"listenersAfterDisconnect":0}
{"case":"disconnect-during-history","serverSawDisconnect":true,"setupSettled":false,"listenersBeforeDisconnect":2,"listenersAfterDisconnect":2}
```

Assertions verify the control's cleanup and the pending setup/listener retention in the blocked case. `output.txt` contains the captured run.

To repeat with the original package set:

```sh
cd core-1.83.0
npm ci --ignore-scripts --no-audit --no-fund
npm run repro
```

## Environment

The following output was captured from the root project using:

```sh
npx envinfo --system --browsers --binaries --npmPackages --npmGlobalPackages
```

```text
System:
    OS: macOS 26.5.2
    CPU: (15) arm64 Apple M5 Pro
    Memory: 277.38 MB / 48.00 GB
    Shell: 5.9 - /bin/zsh
  Binaries:
    Node: 22.23.4 - /Users/akil/.local/share/fnm/node-versions/v22.23.4/installation/bin/node
    npm: 10.9.9 - /Users/akil/.local/share/fnm/node-versions/v22.23.4/installation/bin/npm
    pnpm: 12.21.0 - /opt/homebrew/bin/pnpm
    bun: 1.4.4 - /opt/homebrew/bin/bun
  Browsers:
    Chrome: 158.0.8127.89
    Safari: 26.5.2
  npmPackages:
    @hono/node-server: 1.19.11 => 1.19.11
    @mastra/core: 1.87.0 => 1.87.0
    @mastra/hono: 1.7.29 => 1.7.29
    @mastra/memory: 1.38.0 => 1.38.0
    @mastra/server: 1.87.0 => 1.87.0
    ai: 7.0.154 => 7.0.154
    hono: 4.13.7 => 4.13.7
    zod: 4.6.7 => 4.6.7
  npmGlobalPackages:
    corepack: 0.36.0
    npm: 10.9.9
```

`envinfo.txt` contains the same output. The older configuration changes core, server and the Mastra Hono adapter as shown above; the script, Node/npm versions, other direct packages and test conditions stay the same.
