/** `plan_` plus a 26-character Crockford base32 ULID. */
export const PLAN_ID_PATTERN = /^plan_[0-9A-HJKMNP-TV-Z]{26}$/;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const TIME_MASK = 0xffffffffffffn;
const RANDOM_BYTES = 10;

export interface PlanIdSource {
  now(): number;
  randomBytes(length: number): Uint8Array;
}

export const defaultPlanIdSource: PlanIdSource = {
  now: () => Date.now(),
  randomBytes: (length) => {
    const bytes = new Uint8Array(length);
    globalThis.crypto.getRandomValues(bytes);
    return bytes;
  },
};

/**
 * Mints an opaque id from a 48-bit millisecond timestamp and 80 random bits.
 * The timestamp makes ids useful in audit order without making them security
 * tokens.
 */
export function createOpaqueId(
  prefix: string,
  source: PlanIdSource = defaultPlanIdSource,
): string {
  const time = BigInt(source.now()) & TIME_MASK;
  let value = time;
  for (const byte of source.randomBytes(RANDOM_BYTES)) {
    value = (value << 8n) | BigInt(byte);
  }

  let encoded = "";
  for (let index = 0; index < 26; index += 1) {
    encoded = CROCKFORD.charAt(Number(value & 31n)) + encoded;
    value >>= 5n;
  }

  return `${prefix}_${encoded}`;
}

/**
 * Mints an opaque plan id. The engine, never the model, calls this.
 */
export function createPlanId(
  source: PlanIdSource = defaultPlanIdSource,
): string {
  return createOpaqueId("plan", source);
}
