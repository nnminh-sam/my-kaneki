import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Constant-time secret equality check using SHA-256 digests so lengths never leak.
 * Returns `false` if either value is missing or empty.
 */
export function safeSecretEqual(
  provided: string | null | undefined,
  expected: string | undefined,
): boolean {
  if (!provided || !expected) return false;
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}
