# @e2b/ai-sdk-sandbox

## 0.5.0

### Minor Changes

- aab45cb: Support `@ai-sdk/harness` 2.x. This drops 1.x: upgrade `@ai-sdk/harness` and your harness adapter to 2.x together with this release.

  - Add `createE2BNetworkSandboxSession` and `resumeE2BNetworkSandboxSession` for `HarnessAgent`'s `getSandboxSession`
  - Accept the credential rules harness adapters send, so Claude Code starts with an API key. They apply to every request to the matched host
  - Keep resumed sandboxes alive for `timeoutMs` (30 minutes by default) instead of E2B's shorter default
  - When two processes install the same harness at once, use the snapshot that was saved first instead of failing
  - Build the install snapshot from the template, `setupCommands` and network settings. Session settings such as `envs` and `network.rules` are applied when each sandbox starts, so `setupCommands` can't use them while the snapshot is built
  - Carry over `egressProxy` and `dnsServers` when egress rules change. Pass `egressProxy` to `resumeE2BNetworkSandboxSession` if the proxy uses credentials or TLS
  - `setRequestTransformations` on a resumed session replaces every rule on the sandbox

## 0.4.0

### Minor Changes

- 9b58970: Implement the current AI SDK `SandboxSession` contract: `stat`, `listDirectory`, `deleteFile`, and `spawn({ stdin: true })`. Fixes the Pi harness crash (`sandbox.listDirectory is not a function`). Requires `@ai-sdk/harness` 1.0.207+ and `@ai-sdk/provider-utils` 5.0.91+.

## 0.3.0

### Minor Changes

- 86ebbb2: Implement `setRequestTransformations` / `addRequestTransformations` on the E2B network sandbox session, mapping harness request transformations to E2B per-host egress transform rules. Harness adapters (e.g. `@ai-sdk/harness-claude-code`) now broker credentials at the egress proxy instead of forwarding real API keys into the sandbox. `setNetworkPolicy` preserves the creation-time network baseline and managed transformation rules on every update. Fixes #5.

## 0.2.1

### Patch Changes

- 4dc9085: Fix the release pipeline so a successful publish no longer reports failure.

  The package script was named `publish`, which npm treats as a lifecycle hook and
  runs after a successful `npm publish`. That re-entered `changeset publish`, and the
  nested attempt raced registry propagation: if the just-published version was not yet
  visible it tried to publish it again and failed with "cannot publish over the
  previously published versions", turning a completed release into a red run with the
  version bump commit skipped. The script is now named `release`, so nothing re-enters.

  No runtime code changed; the published module is identical to 0.2.0.

## 0.2.0

### Minor Changes

- 0c4c040: Update dependencies and add SDK integration attribution.

  - Bump `e2b` to `^2.35.0`, `@ai-sdk/harness` to `^1.0.39`, and `@ai-sdk/provider-utils` to `^5.0.12`.
  - Tag requests to E2B with an integration `User-Agent` (`e2b-ai-sdk-sandbox/<version>`) via `ConnectionConfig.setIntegration`, so E2B can attribute traffic from this provider. The version is derived from `package.json`.
  - Look snapshots up with the server-side `name` filter (e2b 2.34+) instead of paging through every team snapshot, and simplify the list-paginator calls (`listSnapshots`/`list`) to rely on the connection options captured at construction rather than re-passing them into `nextItems`.
