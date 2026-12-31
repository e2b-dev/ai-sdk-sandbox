/**
 * Claude Code working inside an E2B sandbox via the AI SDK harness (2.x).
 *
 * The Agent SDK runs in this process and launches the `claude` CLI inside the
 * sandbox. The API key stays here: the sandbox gets a placeholder, and E2B's
 * egress proxy swaps in the real key.
 *
 * The first run installs the CLI and snapshots the result, so later runs start
 * from the snapshot. Set E2B_TEMPLATE to boot from your own template.
 *
 * Run: E2B_API_KEY=... ANTHROPIC_API_KEY=... npx tsx --env-file-if-exists=.env examples/harness.ts
 */
import { HarnessAgent } from '@ai-sdk/harness/agent';
import { createClaudeCode } from '@ai-sdk/harness-claude-code';
import {
  createE2BNetworkSandboxSession,
  resumeE2BNetworkSandboxSession,
} from '@e2b/ai-sdk-sandbox';

const agent = new HarnessAgent({
  // Background tasks keep running in the sandbox while the turn is open.
  harness: createClaudeCode({ backgroundTasks: true }),
  model: process.env.MODEL ?? 'claude-haiku-4-5',
  getSandboxSession: ({ sandboxId, abortSignal }) =>
    resumeE2BNetworkSandboxSession({ sandboxId, abortSignal }),
});

console.log('Creating sandbox (the first run installs Claude Code)…');
const sandboxSession = await createE2BNetworkSandboxSession({
  e2bTemplate: process.env.E2B_TEMPLATE,
  template: await agent.getSandboxTemplate(),
});

try {
  const session = await agent.createSession({ sandboxSession });
  const result = await agent.generate({
    session,
    prompt: 'Write fizzbuzz.js and run it with node. Show me the output.',
  });
  console.log('\n=== Claude Code result ===\n');
  console.log(result.text);
} finally {
  // The agent leaves the sandbox running; kill it here.
  await sandboxSession.destroy();
}
