# ADR-0002: OpenAI Chat Completions as the v1 wire format

- Status: accepted; extended by [ADR-0023](0023-provider-gateway-boundary.md) for v0.3.0
- Date: 2026-12-14

## Context

The agent must work with hosted and local models. Most OpenAI-compatible
providers (DeepSeek, Qwen, Kimi, Ollama, vLLM, LM Studio) implement Chat
Completions streaming with `tool_calls`, but not the newer Responses API.

## Decision

- The v1 provider speaks OpenAI Chat Completions with streaming and `tool_calls`.
- `baseURL`, API key environment variable, model, and extra headers are configurable.
- The internal message and event model is provider-independent; provider adapters
  normalize wire differences.
- Additional adapters (Responses API, Anthropic) may be added behind the same
  `LLMProvider` interface later.

## Consequences

- Broad compatibility from day one and a simple test matrix.
- We forgo provider-specific features that only exist outside Chat Completions.
- Streaming usage data may be unavailable on some providers; token accounting
  falls back to estimation.
