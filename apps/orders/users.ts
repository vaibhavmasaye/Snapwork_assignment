/**
 * ====================================================================================================
 * ORDERS API — password helpers.
 * WHAT:   Argon2id hashing/verification (OWASP parameters), email normalisation, and a "dummy hash"
 *         so a login for an unknown email takes the same time as a wrong password (no user enumeration).
 * CALLED BY: session.ts, scripts/seed-users.ts.   NEXT: none (leaf module).
 * ====================================================================================================
 */
import argon2 from "argon2";
import { randomBytes } from "node:crypto";

// OWASP minimum for Argon2id: 19 MiB memory, 2 iterations, 1 degree of parallelism.
const ARGON2_OPTIONS = { type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, ARGON2_OPTIONS);
}

export function verifyPassword(hash: string, password: string): Promise<boolean> {
  return argon2.verify(hash, password).catch(() => false);
}

let dummyHash: Promise<string> | undefined;

/** A real hash of a random value, verified for unknown accounts so both failure paths cost the same. */
export function dummyPasswordHash(): Promise<string> {
  dummyHash ??= hashPassword(randomBytes(32).toString("base64url"));
  return dummyHash;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}
