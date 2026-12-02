import { randomUUID } from "node:crypto";
import path from "node:path";

const SOURCE_KEY_PATTERN =
  /^uploads\/(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/)?[A-Za-z0-9._-]{1,255}$/;
const TARGET_KEY_PATTERN = /^converted\/[A-Za-z0-9._-]{1,255}\.zip$/;

/**
 * Reduces a client-supplied filename to a safe object-key/archive component.
 * Path separators and everything outside [A-Za-z0-9._-] are replaced.
 */
export function sanitizeFilename(filename: string): string {
  const base = path.basename(filename.replace(/\\/g, "/"));
  const safe = base
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._-]+/, "")
    .replace(/[._-]+$/, "")
    .slice(0, 120);

  return safe.length > 0 ? safe : "upload";
}

export function buildSourceKey(filename: string): string {
  return `uploads/${randomUUID()}/${sanitizeFilename(filename)}`;
}

export function isSafeSourceKey(key: string): boolean {
  return SOURCE_KEY_PATTERN.test(key) && !key.includes("..");
}

export function isSafeTargetKey(key: string): boolean {
  return TARGET_KEY_PATTERN.test(key) && !key.includes("..");
}
