import type { DataFile } from '@/api/types';

/** Test helpers for data files. Not imported by application code. */

/** UTF-8 bytes in a buffer of this realm (the HTTP testing backend checks `instanceof ArrayBuffer`). */
export function textBytes(text: string): ArrayBuffer {
  return Uint8Array.from(new TextEncoder().encode(text)).buffer;
}

/** The bytes' sha256, lowercase hex. */
export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** A DataFile entry for `content`, with its real size and sha256. */
export async function dataFile(
  name: string,
  content: string,
  uploadedAtUtc = '2026-11-05T10:00:00Z'
): Promise<{ file: DataFile; bytes: ArrayBuffer }> {
  const bytes = textBytes(content);
  return {
    file: { name, size: bytes.byteLength, sha256: await sha256Hex(bytes), uploadedAtUtc },
    bytes,
  };
}

/** Lets promises and timers settle. */
export const settle = () => new Promise((resolve) => setTimeout(resolve));
