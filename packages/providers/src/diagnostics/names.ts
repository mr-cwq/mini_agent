export function compareDiagnosticNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function availableNames(names: readonly string[]): string {
  return names.length > 0 ? names.join(", ") : "(none)";
}
