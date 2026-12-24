// Reading the HTTP answers of appliances and APIs: never more than expected, never from somewhere else.
import { err } from './errors.js';

/** The part of a fetch Response this needs; undici's and the global one both fit. */
interface Answer {
  status: number;
  headers: { get(name: string): string | null };
  body: AsyncIterable<unknown> | null;
}

/** More than any JSON answer of PVE or kvmd. */
export const MAX_JSON_BYTES = 8 * 1024 * 1024;
/** More than a JPEG of the largest screen a KVM appliance captures. */
export const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

/** The whole body, or PROTOCOL_ERROR as soon as it passes the limit; the rest is not read. */
export async function readBody(res: Answer, limit: number, target: string, what: string): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (res.body) {
    for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > limit) throw err('PROTOCOL_ERROR', `the answer to ${what} is larger than ${limit} bytes`, { target, cause: 'bad_frame', details: { status: res.status } });
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks);
}

/**
 * Where a redirect points, or null for any other answer. Requests use redirect: 'manual': following
 * one would leave the configured server and its certificate check, and take the credentials along.
 */
export function redirectOf(res: Answer): string | null {
  return res.status >= 300 && res.status < 400 && res.status !== 304 ? res.headers.get('location') ?? 'an unnamed address' : null;
}
