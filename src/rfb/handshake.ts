// RFB 3.8 handshake: version, security types None and VncAuth, SecurityResult, init (§8.1.2).
import { vncAuthResponse } from './des.js';
import { RfbError } from './errors.js';
import { decodePixelFormat, latin1Decode, type PixelFormat } from './messages.js';
import type { StreamReader } from './reader.js';

export const SecurityType = { None: 1, VncAuth: 2, Tight: 16, VeNCrypt: 19 } as const;

export interface HandshakeOptions {
  /**
   * Returns the VNC password when one is configured. Called only when VncAuth is chosen, so the
   * value is revealed at the last moment. Absent: security type None.
   */
  password?: () => string;
  /** ClientInit shared flag (§8.1.2 step 7). Default true: do not disconnect a person's viewer. */
  shared: boolean;
  signal?: AbortSignal;
}

export interface ServerInit {
  version: string;                  // as announced: "003.008"
  security: 'None' | 'VncAuth';
  width: number;
  height: number;
  pixelFormat: PixelFormat;
  name: string;
}

const MAX_REASON = 64 * 1024;
const MAX_NAME = 64 * 1024;

export async function rfbHandshake(reader: StreamReader, opts: HandshakeOptions): Promise<ServerInit> {
  const { signal } = opts;
  const stream = reader.stream;

  // 1. Version: RFB 3.8 only.
  const banner = latin1Decode(await reader.bytes(12, signal));
  const m = /^RFB (\d{3})\.(\d{3})\n$/.exec(banner);
  if (!m) {
    throw new RfbError('PROTOCOL_ERROR', 'rfb_version', `the server did not announce RFB (it sent ${JSON.stringify(banner)})`, { banner });
  }
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const version = `${m[1]}.${m[2]}`;
  if (major < 3 || (major === 3 && minor < 8)) {
    throw new RfbError('PROTOCOL_ERROR', 'rfb_version',
      `the server speaks RFB ${major}.${minor}; this client needs RFB 3.8 or later`, { announced: version });
  }
  await stream.write(new TextEncoder().encode('RFB 003.008\n'));

  // 2. Security types. A count of 0 is a refusal with a reason.
  const count = await reader.u8(signal);
  if (count === 0) {
    const reason = await readReason(reader, signal);
    throw new RfbError('AUTH_FAILED', 'server_refused', `the VNC server refused the connection: ${reason}`, { serverMessage: reason, phase: 'security' });
  }
  const offered = Array.from(await reader.bytes(count, signal));

  // 3. Choice: VncAuth when a password is configured, else None.
  const want = opts.password ? SecurityType.VncAuth : SecurityType.None;
  if (!offered.includes(want)) {
    throw new RfbError('AUTH_FAILED', 'security_mismatch',
      `the VNC server offers security types ${offered.map(describeType).join(', ')}, but this target is configured for ${describeType(want)}`,
      { offered, wanted: want, phase: 'security' });
  }
  await stream.write(Uint8Array.of(want));

  // 4. VncAuth: 16-byte challenge, DES response.
  if (want === SecurityType.VncAuth) {
    const challenge = await reader.bytes(16, signal);
    await stream.write(vncAuthResponse(opts.password!(), challenge));
  }

  // 6. SecurityResult (3.8 sends it after None as well).
  const result = await reader.u32(signal);
  if (result !== 0) {
    const reason = await readReason(reader, signal).catch(() => '');
    if (want === SecurityType.None) {
      // No password was sent, so a refusal here is not about one.
      throw new RfbError('AUTH_FAILED', 'server_refused', `the VNC server refused the connection${reason ? `: ${reason}` : ''}`,
        { serverMessage: reason, securityResult: result, phase: 'security_result' });
    }
    const tooMany = result === 2 || /too many|blacklist|attempt/i.test(reason);
    throw new RfbError('AUTH_FAILED', tooMany ? 'too_many_attempts' : 'bad_password',
      tooMany
        ? `the VNC server is refusing this address after too many failed attempts${reason ? `: ${reason}` : ''}`
        : `the VNC server rejected the password${reason ? `: ${reason}` : ''}`,
      { serverMessage: reason, securityResult: result, phase: 'security_result' });
  }

  // 7. ClientInit, ServerInit.
  await stream.write(Uint8Array.of(opts.shared ? 1 : 0));
  const width = await reader.u16(signal);
  const height = await reader.u16(signal);
  const pixelFormat = decodePixelFormat(await reader.bytes(16, signal));
  const nameLen = await reader.u32(signal);
  if (nameLen > MAX_NAME) throw new RfbError('PROTOCOL_ERROR', 'bad_frame', `desktop name of ${nameLen} bytes`);
  const name = new TextDecoder('utf-8', { fatal: false }).decode(await reader.bytes(nameLen, signal));
  return { version, security: want === SecurityType.VncAuth ? 'VncAuth' : 'None', width, height, pixelFormat, name };
}

async function readReason(reader: StreamReader, signal?: AbortSignal): Promise<string> {
  const len = await reader.u32(signal);
  if (len > MAX_REASON) throw new RfbError('PROTOCOL_ERROR', 'bad_frame', `reason string of ${len} bytes`);
  return new TextDecoder('utf-8', { fatal: false }).decode(await reader.bytes(len, signal));
}

function describeType(t: number): string {
  switch (t) {
    case SecurityType.None: return 'None (1)';
    case SecurityType.VncAuth: return 'VncAuth (2)';
    case SecurityType.Tight: return 'Tight (16)';
    case SecurityType.VeNCrypt: return 'VeNCrypt (19)';
    default: return String(t);
  }
}
