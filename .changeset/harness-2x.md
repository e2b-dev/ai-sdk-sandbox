---
"@e2b/ai-sdk-sandbox": minor
---

Support `@ai-sdk/harness` 2.x. This drops 1.x: upgrade `@ai-sdk/harness` and your harness adapter to 2.x together with this release.

- Add `createE2BNetworkSandboxSession` and `resumeE2BNetworkSandboxSession` for `HarnessAgent`'s `getSandboxSession`
- Accept the credential rules harness adapters send, so Claude Code starts with an API key. They apply to every request to the matched host
- Keep resumed sandboxes alive for `timeoutMs` (30 minutes by default) instead of E2B's shorter default
- When two processes install the same harness at once, use the snapshot that was saved first instead of failing
- Build the install snapshot from the template, `setupCommands` and network settings. Session settings such as `envs` and `network.rules` are applied when each sandbox starts, so `setupCommands` can't use them while the snapshot is built
- Carry over `egressProxy` and `dnsServers` when egress rules change. Pass `egressProxy` to `resumeE2BNetworkSandboxSession` if the proxy uses credentials or TLS
- `setRequestTransformations` on a resumed session replaces every rule on the sandbox
