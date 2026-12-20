import type {
  ProviderAdapterIssue,
  ProviderAdapterValidationResult,
} from "./types.js";

export function validationOk<T>(value: T): ProviderAdapterValidationResult<T> {
  return { ok: true, value };
}

export function validationFail<T>(
  path: string,
  message: string,
): ProviderAdapterValidationResult<T> {
  return { ok: false, issues: [{ path, message }] };
}

export function validationIssues<T>(
  issues: readonly ProviderAdapterIssue[],
): ProviderAdapterValidationResult<T> {
  return { ok: false, issues };
}
