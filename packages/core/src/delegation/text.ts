/** Counts Unicode code points, so surrogate pairs count as one character. */
export function codePointLength(value: string): number {
  return Array.from(value).length;
}

/** Truncates on a code-point boundary and reserves one point for the ellipsis. */
export function truncateCodePoints(value: string, limit: number): string {
  const points = Array.from(value);
  if (points.length <= limit) {
    return value;
  }
  return `${points.slice(0, Math.max(0, limit - 1)).join("")}…`;
}
