---
'@e2b/ai-sdk-sandbox': minor
---

Implement the current AI SDK `SandboxSession` contract: `stat`, `listDirectory`, `deleteFile`, and `spawn({ stdin: true })`. Fixes the Pi harness crash (`sandbox.listDirectory is not a function`). Requires `@ai-sdk/harness` 1.0.207+ and `@ai-sdk/provider-utils` 5.0.91+.
