# ADR-0001: Build the agent loop from scratch

- Status: accepted
- Date: 2026-12-14

## Context

mini-agent is a learning project and a portfolio piece. The core value is
understanding how coding agents work: the model loop, tool dispatch, context
management, permissions, and multi-agent orchestration.

## Decision

Implement the agent loop and orchestration ourselves. Use only a model SDK (or
plain HTTP) for inference. Do not adopt LangGraph, CrewAI, AutoGen, Agno, or
similar orchestration frameworks.

## Consequences

- We own the protocol, state machine, and failure modes, which makes them
  explainable and testable.
- We spend more time on plumbing than a framework user would.
- Frameworks may still be used later for comparison experiments, never as the
  runtime dependency of the product.
