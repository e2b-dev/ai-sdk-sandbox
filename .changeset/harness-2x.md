---
"@e2b/ai-sdk-sandbox": minor
---

Support `@ai-sdk/harness` 2.x. This drops 1.x: upgrade `@ai-sdk/harness` and your harness adapter to 2.x together with this release.

- Add `createE2BNetworkSandboxSession` and `resumeE2BNetworkSandboxSession` for `HarnessAgent`'s `getSandboxSession`
- Accept the credential rules harness adapters send, so Claude Code starts with an API key. They apply to every request to the matched host
- Keep resumed sandboxes alive for `timeoutMs` (30 minutes by default) instead of E2B's shorter default
- When two processes install the same harness at once, use the snapshot that was saved first instead of failing
- Security: keep a session's `envs` and other settings out of the shared install snapshot. Before, later sessions with the same harness could see the `envs` of the session that built it. `setupCommands` no longer see `envs` when a snapshot is built
- Security: changing egress rules no longer drops the sandbox's `egressProxy` and `dnsServers`. Pass `egressProxy` to `resumeE2BNetworkSandboxSession` if the proxy has credentials or TLS
- Security: `setRequestTransformations` on a resumed session removes rules left by earlier sessions
