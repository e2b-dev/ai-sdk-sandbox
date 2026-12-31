import {
  HarnessCapabilityUnsupportedError,
  type HarnessV2NetworkPolicy,
  type HarnessV2NetworkSandboxSession,
  type HarnessV2PortEndpoint,
  type HarnessV2RequestTransformation,
} from '@ai-sdk/harness';
import type { Experimental_SandboxSession as SandboxSession } from '@ai-sdk/provider-utils';
import { ALL_TRAFFIC } from 'e2b';
import type {
  Sandbox,
  SandboxEgressProxyOpts,
  SandboxNetworkInfo,
  SandboxNetworkRules,
  SandboxNetworkUpdate,
} from 'e2b';
import { E2BSandboxSession } from './e2b-sandbox-session';

const E2B_PROVIDER_ID = 'e2b-sandbox';

/**
 * `HarnessV2NetworkSandboxSession` backed by an E2B `Sandbox`. The provider's
 * `createSession()` returns one of these. It extends {@link E2BSandboxSession}
 * with the infra surface (ports, lifecycle, network policy). It owns the
 * sandbox's lifecycle only when the provider created it; when the provider was
 * given an existing sandbox, `stop()` and `destroy()` are no-ops (caller
 * retains ownership).
 *
 * Lifecycle maps to E2B's pause/kill model: `stop()` pauses the sandbox
 * (resumable via the provider's `resumeSession`), `destroy()` kills it.
 */
export class E2BNetworkSandboxSession
  extends E2BSandboxSession
  implements HarnessV2NetworkSandboxSession
{
  readonly id: string;
  readonly defaultWorkingDirectory: string;
  private exposedPorts: number[];
  private readonly ownsLifecycle: boolean;
  private readonly egressProxy?: SandboxEgressProxyOpts;
  private readonly resumed: boolean;
  private stopped = false;
  private destroyed = false;

  constructor(input: {
    sandbox: Sandbox;
    workingDirectory: string;
    ports?: ReadonlyArray<number>;
    ownsLifecycle: boolean;
    /** The sandbox's proxy. Needed to change egress rules without dropping it. */
    egressProxy?: SandboxEgressProxyOpts;
    /** Whether an earlier session may have left rules on this sandbox. */
    resumed?: boolean;
  }) {
    super(input.sandbox);
    this.id = input.sandbox.sandboxId;
    // The provider resolves the live sandbox's working directory once (via
    // `pwd`) and passes it in for this spec-required property.
    this.defaultWorkingDirectory = input.workingDirectory;
    this.exposedPorts = [...(input.ports ?? [])];
    this.ownsLifecycle = input.ownsLifecycle;
    this.egressProxy = input.egressProxy;
    this.resumed = input.resumed ?? false;
  }

  get ports(): ReadonlyArray<number> {
    return this.exposedPorts;
  }

  restricted(): SandboxSession {
    return new E2BSandboxSession(this.sandbox);
  }

  getPortEndpoint = async (options: {
    port: number;
    protocol?: 'http' | 'https' | 'ws';
  }): Promise<HarnessV2PortEndpoint> => {
    // E2B port URLs are public and carry auth in the URL itself, so the
    // endpoint needs no extra headers.
    return { url: await this.getPortUrl(options) };
  };

  getPortUrl = async (options: {
    port: number;
    protocol?: 'http' | 'https' | 'ws';
  }): Promise<string> => {
    // E2B exposes any listening port via getHost(); no pre-declaration needed.
    const host = this.sandbox.getHost(options.port);
    // E2B terminates TLS, so http→https and ws→wss.
    const protocol = options.protocol ?? 'https';
    const scheme = protocol === 'ws' ? 'wss' : 'https';
    return `${scheme}://${host}`;
  };

  setNetworkPolicy = async (policy: HarnessV2NetworkPolicy): Promise<void> => {
    const policyUpdate = toE2BNetworkUpdate(policy);
    await this.enqueueNetworkChange(() =>
      this.pushNetwork({ policy: policyUpdate, transformations: this.transformations }),
    );
  };

  /**
   * Replace the transformation rules this session manages. Credentials in
   * `transform.headers` are injected by E2B's egress proxy after the request
   * leaves the sandbox — the values never enter the sandbox itself.
   *
   * E2B matches by host only: `path` limits, and `method` limits on credential
   * rules, are not enforced. Every HTTPS request to the host gets the headers,
   * so use a credential that is safe for the whole host.
   *
   * On a resumed session this replaces every rule on the sandbox, including
   * creation-time ones: E2B doesn't record which session added a rule, and
   * keeping them all would leave a revoked credential active.
   */
  setRequestTransformations = async (
    transformations: ReadonlyArray<HarnessV2RequestTransformation>,
  ): Promise<void> => {
    const replacementTransformations = validateAndCopyTransformations(transformations);
    await this.enqueueNetworkChange(() =>
      this.pushNetwork({
        policy: this.policyUpdate,
        transformations: replacementTransformations,
        keepBaselineRules: !this.resumed,
      }),
    );
  };

  /**
   * Add transformation rules without replacing the ones already managed.
   * Applied host-wide, like {@link setRequestTransformations}.
   */
  addRequestTransformations = async (
    transformations: ReadonlyArray<HarnessV2RequestTransformation>,
  ): Promise<void> => {
    const additionalTransformations = validateAndCopyTransformations(transformations);
    await this.enqueueNetworkChange(() =>
      this.pushNetwork({
        policy: this.policyUpdate,
        transformations: [...this.transformations, ...additionalTransformations],
      }),
    );
  };

  // E2B's network update replaces all egress config atomically (omitted
  // fields are cleared on the server), so every change sends a merged payload:
  // the creation-time baseline (captured lazily from getInfo() before the
  // first mutation), the last policy set through this session, and the
  // session-managed transformation rules. A per-session queue serializes the
  // replace-all updates, and state commits only after the update succeeds.
  private policyUpdate: SandboxNetworkUpdate | null = null;
  private transformations: HarnessV2RequestTransformation[] = [];
  private keepBaselineRules = true;
  private baselinePromise: Promise<{
    network: SandboxNetworkInfo | undefined;
    // Top-level on SandboxInfo, not part of `network` — captured separately
    // so a sandbox created with allowInternetAccess:false keeps it.
    allowInternetAccess: boolean | undefined;
  }> | null = null;
  private networkQueue: Promise<unknown> = Promise.resolve();

  private enqueueNetworkChange = <T>(task: () => Promise<T>): Promise<T> => {
    const run = this.networkQueue.then(task, task);
    this.networkQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  private getBaseline = (): Promise<{
    network: SandboxNetworkInfo | undefined;
    allowInternetAccess: boolean | undefined;
  }> => {
    // Fail the mutation rather than silently wiping creation-time egress
    // config; a rejected read is not cached so the next call retries.
    this.baselinePromise ??= this.sandbox.getInfo().then(
      (info) => ({
        network: info.network,
        allowInternetAccess: info.allowInternetAccess,
      }),
      (error) => {
        this.baselinePromise = null;
        throw error;
      },
    );
    return this.baselinePromise;
  };

  private pushNetwork = async (candidate: {
    policy: SandboxNetworkUpdate | null;
    transformations: HarnessV2RequestTransformation[];
    keepBaselineRules?: boolean;
  }): Promise<void> => {
    const baseline = await this.getBaseline();
    const keepBaselineRules = candidate.keepBaselineRules ?? this.keepBaselineRules;
    // A policy set through this session replaces the baseline allow/deny
    // lists; baseline rules persist underneath the managed ones until a
    // resumed session replaces them.
    const access: SandboxNetworkUpdate = candidate.policy ?? {
      allowOut: baseline.network?.allowOut,
      denyOut: baseline.network?.denyOut,
      allowInternetAccess: baseline.allowInternetAccess,
    };
    await this.sandbox.updateNetwork({
      ...access,
      dnsServers: baseline.network?.dnsServers,
      egressProxy: this.resolveEgressProxy(baseline.network),
      rules: toE2BRules(
        keepBaselineRules ? baseline.network?.rules : undefined,
        candidate.transformations,
      ),
    });
    this.keepBaselineRules = keepBaselineRules;
    this.policyUpdate = candidate.policy;
    this.transformations = candidate.transformations;
  };

  // An update without `egressProxy` sends traffic out directly, and E2B never
  // returns the proxy's password or CA certificate. Fail rather than bypass it.
  private resolveEgressProxy(
    network: SandboxNetworkInfo | undefined,
  ): SandboxEgressProxyOpts | undefined {
    const current = network?.egressProxy;
    if (current == null) {
      return undefined;
    }
    if (this.egressProxy != null) {
      return this.egressProxy;
    }
    if (current.username != null || current.tls != null) {
      throw new HarnessCapabilityUnsupportedError({
        harnessId: E2B_PROVIDER_ID,
        message:
          'This sandbox uses an egress proxy with credentials or TLS. Pass the same `egressProxy` to resumeE2BNetworkSandboxSession to change its network rules.',
      });
    }
    return { address: current.address };
  }

  // E2B reaches any listening port via getHost(), so "exposing" a port is just
  // advertising it on `ports`. Full-replacement semantics per the spec. There's
  // no remote call to abort here; `abortSignal` is honoured only as a pre-check
  // for parity with the spec signature and the rest of this class.
  setPorts = async (
    ports: ReadonlyArray<number>,
    options?: { abortSignal?: AbortSignal },
  ): Promise<void> => {
    options?.abortSignal?.throwIfAborted();
    this.exposedPorts = [...ports];
  };

  stop = async (): Promise<void> => {
    if (!this.ownsLifecycle || this.stopped || this.destroyed) {
      return;
    }
    // pause() keeps the filesystem + memory so resumeSession() can reattach.
    // Set the flag only after success so a transient failure stays retryable.
    await this.sandbox.pause();
    this.stopped = true;
  };

  destroy = async (): Promise<void> => {
    // Idempotent, and still kills a sandbox that was previously stopped/paused.
    if (!this.ownsLifecycle || this.destroyed) {
      return;
    }
    await this.sandbox.kill();
    this.destroyed = true;
  };
}

/**
 * E2B allows one transform rule per host, carrying up to 20 headers. So the
 * rules payload is simply "headers grouped by host": the sandbox's existing
 * rules first, then every managed transformation merged in on top (later
 * headers win). Host keys are lower-cased because E2B requires them to be
 * unique ignoring case.
 */
export function toE2BRules(
  existing: SandboxNetworkInfo['rules'] | undefined,
  transformations: ReadonlyArray<HarnessV2RequestTransformation>,
): SandboxNetworkRules | undefined {
  const headersByHost: Record<string, Record<string, string>> = {};
  for (const [host, rules] of Object.entries(existing ?? {})) {
    headersByHost[host.toLowerCase()] = Object.assign(
      {},
      ...rules.map((rule) => rule.transform?.headers),
    );
  }
  for (const { match, transform } of transformations) {
    const host = match.host.toLowerCase();
    headersByHost[host] = { ...headersByHost[host], ...transform.headers };
  }
  const hosts = Object.keys(headersByHost);
  if (hosts.length === 0) {
    return undefined;
  }
  return Object.fromEntries(
    hosts.map((host) => [
      host,
      [{ transform: { headers: headersByHost[host] } }],
    ]),
  );
}

/**
 * Validate and defensively copy harness request transformations for
 * session-managed state.
 *
 * E2B's egress proxy matches rules by host only. A `path` matcher is accepted
 * and applied host-wide — the injected headers still only ever go to the
 * matched host. Rejecting it is not an option: `@ai-sdk/harness`'s
 * `createCredentialRequestTransformation` emits `path` whenever the API base
 * URL has one (AI Gateway `/v1`, custom `ANTHROPIC_BASE_URL`), and a rejection
 * would make adapters fall back to forwarding real secrets into the sandbox.
 *
 * Credential rules (see {@link isCredentialRule}) are applied host-wide too,
 * including their `method`. Every other `method`, `queryString`, or `headers`
 * matcher is rejected rather than silently widened. Note that a rules entry
 * does not allow egress by itself: under an allow-list policy the host must
 * also be reachable.
 */
export function validateAndCopyTransformations(
  transformations: ReadonlyArray<HarnessV2RequestTransformation>,
): HarnessV2RequestTransformation[] {
  return transformations.map((transformation) => {
    const { host, path, method, queryString, headers } = transformation.match;
    const hasUnenforceableMatcher =
      queryString != null ||
      ((method != null || headers != null) && !isCredentialRule(transformation));
    if (hasUnenforceableMatcher) {
      throw new HarnessCapabilityUnsupportedError({
        harnessId: E2B_PROVIDER_ID,
        message:
          'E2B egress rules match requests by host (a path matcher is applied host-wide); queryString matchers, and method or headers matchers outside a credential placeholder rule, are not supported.',
      });
    }
    return {
      match: { host, ...(path == null ? {} : { path: structuredClone(path) }) },
      transform: { headers: { ...transformation.transform.headers } },
    };
  });
}

/**
 * Whether a rule swaps a credential placeholder for the real credential: every
 * matched header has an exact name and value, and the transform overwrites it.
 * This is what `createCredentialRequestTransformation` emits. The sandbox holds
 * the placeholder, so dropping the header matcher grants it nothing new.
 * Dropping `method` does: the credential then works for any method on the host.
 */
function isCredentialRule({
  match,
  transform,
}: HarnessV2RequestTransformation): boolean {
  const replaced = new Set(
    Object.keys(transform.headers).map((name) => name.toLowerCase()),
  );
  return (
    match.headers != null &&
    match.headers.length > 0 &&
    match.headers.every(
      ({ key, value }) =>
        key != null &&
        'exact' in key &&
        value != null &&
        'exact' in value &&
        replaced.has(key.exact.toLowerCase()),
    )
  );
}

/** Map the harness network policy onto an E2B network update. */
export function toE2BNetworkUpdate(
  policy: HarnessV2NetworkPolicy,
): SandboxNetworkUpdate {
  switch (policy.mode) {
    case 'allow-all':
      return { allowInternetAccess: true };
    case 'deny-all':
      return { allowInternetAccess: false };
    case 'custom': {
      const allowOut = [
        ...(policy.allowedHosts ?? []),
        ...(policy.allowedCIDRs ?? []),
      ];
      const denyOut = [...(policy.deniedCIDRs ?? [])];
      // `custom` is an allow-list (only allowOut is reachable, everything else
      // denied). E2B enforces that only when ALL_TRAFFIC is in denyOut, and its
      // API rejects an allowOut without it — so add it whenever we allow-list.
      if (allowOut.length > 0 && !denyOut.includes(ALL_TRAFFIC)) {
        denyOut.push(ALL_TRAFFIC);
      }
      const update: SandboxNetworkUpdate = {};
      if (allowOut.length > 0) {
        update.allowOut = allowOut;
      }
      if (denyOut.length > 0) {
        update.denyOut = denyOut;
      }
      if (update.allowOut == null && update.denyOut == null) {
        throw new HarnessCapabilityUnsupportedError({
          harnessId: E2B_PROVIDER_ID,
          message:
            'Custom network policy requires at least one of allowedHosts, allowedCIDRs, or deniedCIDRs to be non-empty.',
        });
      }
      return update;
    }
  }
}
