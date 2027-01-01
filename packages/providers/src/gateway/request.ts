import {
  type Message,
  type ProviderRequest,
  projectMessagesForProvider,
} from "@mini-agent/core";
import type { ResolvedProviderProfile } from "../config/resolve.js";

/**
 * Projects conversation messages for one candidate adapter, model, and
 * connection: foreign opaque metadata is stripped and reasoning blocks bound
 * only to another adapter/model/connection are dropped. Malformed message
 * shapes are passed through so adapter preflight can report path-named issues.
 */
export function projectGatewayMessages(
  messages: readonly Message[],
  candidate: ResolvedProviderProfile,
): Message[] {
  try {
    return projectMessagesForProvider(messages, {
      adapter: candidate.adapter.id,
      model: candidate.profile.model,
      connection: candidate.connectionName,
    });
  } catch {
    return [...messages];
  }
}

/**
 * Builds the request sent to one candidate: rewrites `model`, applies
 * candidate profile `temperature`, `maxOutputTokens`, and `generation`
 * defaults only when the incoming request omits them, then projects messages
 * for the candidate adapter and model. Explicit request values always win.
 */
export function buildGatewayCandidateRequest(
  request: ProviderRequest,
  candidate: ResolvedProviderProfile,
): ProviderRequest {
  const profile = candidate.profile;
  const temperature = request.temperature ?? profile.temperature;
  const maxOutputTokens = request.maxOutputTokens ?? profile.maxOutputTokens;
  const generation = request.generation ?? profile.generation;

  const result: ProviderRequest = {
    ...request,
    model: profile.model,
    messages: projectGatewayMessages(request.messages, candidate),
  };
  if (temperature === undefined) {
    delete result.temperature;
  } else {
    result.temperature = temperature;
  }
  if (maxOutputTokens === undefined) {
    delete result.maxOutputTokens;
  } else {
    result.maxOutputTokens = maxOutputTokens;
  }
  if (generation === undefined) {
    delete result.generation;
  } else {
    result.generation = generation;
  }
  return result;
}
