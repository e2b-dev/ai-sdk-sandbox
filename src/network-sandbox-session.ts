import {
  HarnessCapabilityUnsupportedError,
  type HarnessV1SandboxSessionCreateOptions,
  type HarnessV1SandboxSessionResumeOptions,
} from '@ai-sdk/harness';
import type { ConnectionOpts, SandboxEgressProxyOpts, SandboxOpts } from 'e2b';
import type { E2BNetworkSandboxSession } from './e2b-network-sandbox-session';
import { connectSession, createE2BSandbox } from './e2b-sandbox';

export type E2BNetworkSandboxSessionCreateOptions =
  HarnessV1SandboxSessionCreateOptions<
    Omit<SandboxOpts, 'template'> & {
      /** E2B template name or id to boot from (not the harness `template`). */
      e2bTemplate?: string;
      /** Ports advertised on `session.ports`. Not needed by 2.x harnesses. */
      ports?: ReadonlyArray<number>;
      /**
       * Shell commands run once, before `template`. With `template` they become
       * part of the shared snapshot, so they can't read this call's `envs`.
       */
      setupCommands?: ReadonlyArray<string>;
    }
  >;

export type E2BNetworkSandboxSessionResumeOptions =
  HarnessV1SandboxSessionResumeOptions<
    ConnectionOpts & {
      /** Time to keep the resumed sandbox alive. Defaults to 30 minutes. */
      timeoutMs?: number;
      ports?: ReadonlyArray<number>;
      /** Required when the sandbox was created with a proxy that has credentials or TLS. */
      egressProxy?: SandboxEgressProxyOpts;
    }
  >;

/**
 * Create a sandbox to hand to `HarnessAgent.createSession({ sandboxSession })`.
 * Pass `template: await agent.getSandboxTemplate()` to install the harness once
 * and start later sandboxes from its snapshot.
 *
 * E2B assigns sandbox ids, so `sandboxId` is refused. Emulating it with a
 * metadata lookup is unsafe: a new sandbox takes a moment to show up in
 * `Sandbox.list`, and a missed lookup would start a second, empty sandbox.
 */
export async function createE2BNetworkSandboxSession(
  options: E2BNetworkSandboxSessionCreateOptions = {},
): Promise<E2BNetworkSandboxSession> {
  const { sandboxId, template, abortSignal, e2bTemplate, ...settings } = options;
  if (sandboxId != null) {
    throw new HarnessCapabilityUnsupportedError({
      harnessId: 'e2b-sandbox',
      message:
        'E2B assigns sandbox ids. Create without sandboxId and store session.id to resume.',
    });
  }
  return createE2BSandbox({
    ...settings,
    ...(e2bTemplate != null ? { template: e2bTemplate } : {}),
  }).createSession({
    abortSignal,
    ...(template != null
      ? {
          // The snapshot contains the base template and setup, so key it on them.
          identity: JSON.stringify([
            template.identity,
            e2bTemplate ?? (settings.mcp != null ? 'mcp-gateway' : null),
            settings.setupCommands ?? [],
          ]),
          onFirstCreate: (session, opts) => template.prepare({ session, ...opts }),
        }
      : {}),
  });
}

/**
 * Reattach to a sandbox by its `session.id`, resuming it when paused. Use it as
 * `HarnessAgent`'s `getSandboxSession`. Throws when the sandbox is gone.
 */
export async function resumeE2BNetworkSandboxSession(
  options: E2BNetworkSandboxSessionResumeOptions,
): Promise<E2BNetworkSandboxSession> {
  const { sandboxId, abortSignal, timeoutMs, ports, egressProxy, ...connection } =
    options;
  abortSignal?.throwIfAborted();
  return connectSession({
    sandboxId,
    connection,
    timeoutMs,
    ports,
    egressProxy,
    abortSignal,
  });
}
