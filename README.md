# AI SDK - E2B Sandbox

*This package is **experimental** and targets AI SDK 7 (now stable).*

Run your agent's code inside [E2B](https://e2b.dev) sandboxes from the [AI SDK](https://ai-sdk.dev). It's the E2B counterpart to [@ai-sdk/sandbox-vercel](https://github.com/vercel/ai/tree/main/packages/sandbox-vercel). Drop it into a `HarnessAgent`, or hand a session straight to your AI SDK tools.

For how the harness itself works, see the [AI SDK harness docs](https://ai-sdk.dev/v7/docs/ai-sdk-harnesses/overview).

## Setup

```bash
npm i @e2b/ai-sdk-sandbox
```

Set `E2B_API_KEY` (or pass `apiKey` in the settings). Calling `createE2BSandbox()` doesn't reach E2B on its own. The sandbox is created when you call `createSession()`.

## Usage

```ts
import { createE2BSandbox } from '@e2b/ai-sdk-sandbox';

const e2bSandbox = createE2BSandbox({ template: 'base' });

const sandboxSession = await e2bSandbox.createSession();
// restricted() returns the same sandbox narrowed to the tool-safe surface
// (file I/O, run, spawn) with no lifecycle or network controls — this is what
// you hand an AI SDK tool's execute().
const restrictedSandboxSession = sandboxSession.restricted();

await restrictedSandboxSession.writeTextFile({ path: 'hello.txt', content: 'hi' });

const { stdout } = await restrictedSandboxSession.run({ command: 'cat hello.txt' });
console.log(stdout); // "hi"

await sandboxSession.stop();
```

`restricted()` gives you an `Experimental_SandboxSession`: the **same underlying sandbox**, narrowed to the tool-facing surface (file I/O, `run`, `spawn`), just a view with the infra bits (`ports`, `getPortEndpoint`, `setNetworkPolicy`, `stop`) removed. That's the security boundary: code you hand the restricted view can't stop the box or change its network policy. Pass it to an AI SDK tool's `execute()` via `experimental_sandbox`; the full session stays with the harness. (See the [harness docs](https://ai-sdk.dev/v7/docs/ai-sdk-harnesses/overview) for the `restricted()` contract.)

### Settings

Everything goes in the object you pass to `createE2BSandbox(...)`:

```ts
const e2bSandbox = createE2BSandbox({
  template: 'base',                                // any E2B SandboxOpts
  envs: { NODE_ENV: 'production' },
  timeoutMs: 10 * 60 * 1000,                       // optional; defaults to 30 min
  ports: [3000],                                   // provider option
  setupCommands: ['sudo npm install -g pnpm@9'],   // provider option
});
```

Any of E2B's `[SandboxOpts](https://e2b.dev/docs)` (`template`, `envs`, `metadata`, `network`, and so on) are forwarded straight through. The provider adds two more options that aren't part of E2B's SDK:


| option          | default | what it does                                                                                                                                                                         |
| --------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ports`         | `[]`    | Ports to advertise on `session.ports`. The harness bridge binds to the first one. E2B can reach any listening port through `getHost`, so this is really just the list it advertises. |
| `setupCommands` | `[]`    | Commands to run once on a fresh sandbox, before the harness bootstraps. For example, `['sudo npm install -g pnpm@9']` to add pnpm for the claude-code/codex adapters.                |


Already have a sandbox? Pass it as `sandbox` to reuse it (handy when you want to share one across sessions). The provider won't touch its lifecycle, so `stop()` and `destroy()` become no-ops and cleanup stays yours.

```ts
import { createE2BSandbox } from '@e2b/ai-sdk-sandbox';
import { Sandbox } from 'e2b';

const e2bSandbox = createE2BSandbox({
  sandbox: await Sandbox.create({ template: 'base' }),
});
```

### Mid-session network policy

You can tighten or loosen outbound access on a sandbox that's already running:

```ts
await sandboxSession.setNetworkPolicy?.({
  mode: 'custom',
  allowedHosts: ['api.example.com'],
  deniedCIDRs: ['169.254.169.254/32'],
});
```

### Request transformations and credential brokering

`setRequestTransformations()` replaces the managed rules,
`addRequestTransformations()` adds without replacing. Headers in
`transform.headers` are injected by E2B's egress proxy after the request
leaves the sandbox, so real credentials never enter it — harness adapters
use this automatically for their model API keys.

E2B matches rules by host. A `path` matcher is applied host-wide. So are the
credential rules harness adapters send, which match a placeholder header and
replace it with the real key: every HTTPS request from the sandbox to that host
gets the key, whatever its method or path. Use a key scoped to what the agent
may do. Any other `method`, `headers`, or `queryString` matcher is rejected
rather than silently widened. E2B allows one transform
rule per host, so multiple transformations for the same host are merged into
one rule (later headers override earlier ones). Rules match the host
exactly (a rule for `example.com` does not cover `www.example.com`) and the
egress proxy transforms HTTPS requests only. Network policies remain
authoritative over which hosts can be reached. See
`examples/request-transformations.ts` for a live end-to-end check.

### Running an agent (Claude Code, Codex, Pi)

Requires `@ai-sdk/harness` 2.x. Create a sandbox, hand it to the agent, and give the agent a way to reattach to it later:

```ts
import { HarnessAgent } from '@ai-sdk/harness/agent';
import { createClaudeCode } from '@ai-sdk/harness-claude-code';
import {
  createE2BNetworkSandboxSession,
  resumeE2BNetworkSandboxSession,
} from '@e2b/ai-sdk-sandbox';

const agent = new HarnessAgent({
  harness: createClaudeCode({ backgroundTasks: true }),
  getSandboxSession: ({ sandboxId, abortSignal }) =>
    resumeE2BNetworkSandboxSession({ sandboxId, abortSignal }),
});

const sandboxSession = await createE2BNetworkSandboxSession({
  template: await agent.getSandboxTemplate(), // the harness install, snapshotted once
  lifecycle: { onTimeout: 'pause' }, // keep the files when the timeout hits
});
const session = await agent.createSession({ sandboxSession });
// Store session.sandboxId to continue in another process.
```

- `createE2BNetworkSandboxSession` takes the same options as `createE2BSandbox`, except that the E2B template is `e2bTemplate`, because the harness uses `template` for its own install recipe. Set `e2bTemplate` when the agent needs more tools or memory than the `base` template has.
- E2B assigns sandbox ids, so you can't pick your own `sandboxId`. Store the one you get.
- `resumeE2BNetworkSandboxSession` keeps the sandbox alive for `timeoutMs`, 30 minutes by default. Raise it for longer background tasks.
- If you create the sandbox with a `network.egressProxy` that has credentials or TLS, pass the same `egressProxy` to `resumeE2BNetworkSandboxSession`. E2B doesn't return those secrets, and without them the network rules can't be changed safely.
- The install snapshot is shared between sessions, so `setupCommands` can't read `envs` when you pass `template`.
- E2B kills a sandbox when its timeout hits unless you set `lifecycle: { onTimeout: 'pause' }`.
- The agent leaves the sandbox to you: call `sandboxSession.destroy()` when done.

A runnable version lives in `examples/harness.ts`.

## Good to know

A few E2B-specific behaviors worth knowing:

- `stop()` **pauses** the sandbox, so you can pick it back up later with `resumeSession`. `destroy()` kills it for good.
- `createE2BSandbox().resumeSession` works off a session-id tag in the sandbox metadata (E2B assigns the ids, so there's no name to look up), so pass a `sessionId` to `createSession` if you plan to resume.
- `run` and `spawn` switch off E2B's 60-second per-command timeout, so long builds and background servers don't get cut off. The overall sandbox `timeoutMs` still applies.
- When you pass the harness `template` (e.g. the claude-code/codex install), it runs **once**: it's captured as a snapshot and later sessions fork from it instead of re-running it. The snapshot is matched by name via `listSnapshots`, so even a cold start reuses it. For setup you control ahead of time, a prebuilt template is lighter.

## Examples

- `examples/basic.ts`: the session surface on its own (write, run, spawn)
- `examples/harness.ts`: Claude Code working inside an E2B sandbox
- `examples/resume.ts`: pause a sandbox and pick it back up
- `examples/build-template.ts`: build a custom template (bakes pnpm in) to pass as `template`

Run any of them with `npm run example:basic` (they read `.env`).

## License

MIT