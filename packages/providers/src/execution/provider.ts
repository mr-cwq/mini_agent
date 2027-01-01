import type { ProviderMetadata } from "@mini-agent/core";
import {
  type CapabilityDescriptor,
  ConfigError,
  type LLMProvider,
  type ProviderEvent,
  type ProviderRequest,
} from "@mini-agent/core";
import {
  isAttemptAwareProvider,
  type ProviderAttemptContext,
} from "../attempt.js";
import { runProviderAttempts } from "./attempt-engine.js";
import type {
  ProviderExecutionPolicy,
  ProviderExecutionPolicyInput,
} from "./policy.js";
import {
  type ProviderExecutionObserver,
  type ProviderExecutionPorts,
  ProviderExecutionRuntime,
} from "./runtime.js";

export interface ResilientProviderOptions {
  /** Connection key for state/observations; defaults to the inner provider name. */
  connection?: string;
  /** Policy overrides merged onto the runtime's base policy. */
  policy?: ProviderExecutionPolicyInput;
  /** Shared execution runtime; when omitted a new isolated runtime is created. */
  runtime?: ProviderExecutionRuntime;
  /** Ports used only when `runtime` is omitted. */
  ports?: ProviderExecutionPorts;
  /** Observer used only when `runtime` is omitted. */
  observer?: ProviderExecutionObserver;
}

/**
 * `LLMProvider` decorator applying the shared execution pipeline: linked
 * attempt cancellation, headers/idle/total timeouts, pre-output retry with
 * Retry-After/backoff, error enrichment, cleanup, and isolated observation.
 * `name` and `capabilities` are transparently preserved for adapter identity.
 */
export class ResilientProvider implements LLMProvider {
  readonly name: string;
  readonly capabilities?: CapabilityDescriptor;
  readonly connection: string;
  readonly runtime: ProviderExecutionRuntime;
  readonly policy: ProviderExecutionPolicy;

  private readonly inner: LLMProvider;

  constructor(inner: LLMProvider, options: ResilientProviderOptions = {}) {
    this.inner = inner;
    this.name = inner.name;
    this.capabilities = inner.capabilities;

    const runtime =
      options.runtime ??
      new ProviderExecutionRuntime({
        ...(options.policy !== undefined ? { policy: options.policy } : {}),
        ...(options.ports !== undefined ? { ports: options.ports } : {}),
        ...(options.observer !== undefined
          ? { observer: options.observer }
          : {}),
      });
    this.runtime = runtime;
    this.policy =
      options.runtime !== undefined
        ? runtime.resolvePolicy(options.policy)
        : runtime.policy;

    const connection = (
      options.connection ??
      inner.connection ??
      inner.name
    ).trim();
    if (connection === "") {
      throw new ConfigError(
        "ResilientProvider requires a non-empty connection name.",
      );
    }
    this.connection = connection;
  }

  async *stream(request: ProviderRequest): AsyncGenerator<ProviderEvent> {
    yield* this.streamWithObserver(request, undefined);
  }

  /**
   * Streams like {@link stream} while delivering attempt observations for this
   * call to an optional per-call observer. The runtime observer still receives
   * every attempt; the per-call hook lets callers correlate attempts, usage,
   * and request ids without cross-talk between concurrent calls.
   */
  async *streamObserved(
    request: ProviderRequest,
    observer: ProviderExecutionObserver,
  ): AsyncGenerator<ProviderEvent> {
    yield* this.streamWithObserver(request, observer);
  }

  private async *streamWithObserver(
    request: ProviderRequest,
    observer: ProviderExecutionObserver | undefined,
  ): AsyncGenerator<ProviderEvent> {
    yield* runProviderAttempts({
      adapter: this.name,
      connection: this.connection,
      model: request.model,
      runtime: this.runtime,
      policy: this.policy,
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
      operationKind: "stream",
      surface: "stream",
      ...(observer !== undefined ? { observer } : {}),
      executeAttempt: (context) => this.executeAttempt(request, context),
    });
  }

  private executeAttempt(
    request: ProviderRequest,
    context: ProviderAttemptContext,
  ): AsyncIterable<ProviderEvent> {
    const attemptRequest: ProviderRequest = {
      ...request,
      signal: context.signal,
    };
    const stream = isAttemptAwareProvider(this.inner)
      ? this.inner.streamAttempt(attemptRequest, context)
      : this.inner.stream(attemptRequest);
    return this.stampMetadataConnection(stream);
  }

  private async *stampMetadataConnection(
    stream: AsyncIterable<ProviderEvent>,
  ): AsyncGenerator<ProviderEvent> {
    for await (const event of stream) {
      yield stampEventMetadataConnection(event, this.connection);
    }
  }
}

function stampEventMetadataConnection(
  event: ProviderEvent,
  connection: string,
): ProviderEvent {
  if (
    (event.type !== "reasoning_end" && event.type !== "done") ||
    event.providerMetadata === undefined
  ) {
    return event;
  }
  let changed = false;
  const metadata: ProviderMetadata = event.providerMetadata.map((entry) => {
    if (entry.connection !== undefined) {
      return entry;
    }
    changed = true;
    return { ...entry, connection };
  });
  return changed ? { ...event, providerMetadata: metadata } : event;
}

/** Creates a resilient provider wrapper around an existing LLMProvider. */
export function createResilientProvider(
  inner: LLMProvider,
  options: ResilientProviderOptions = {},
): ResilientProvider {
  return new ResilientProvider(inner, options);
}
