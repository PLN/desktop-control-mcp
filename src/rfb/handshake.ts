// RFB 3.8 handshake: version, security types None, VncAuth and VeNCrypt Plain, SecurityResult, init
// (§8.1.2).
import { vncAuthResponse } from './des.js';
import { RfbError } from './errors.js';
import { decodePixelFormat, latin1Decode, type PixelFormat } from './messages.js';
import type { StreamReader } from './reader.js';

export const SecurityType = { None: 1, VncAuth: 2, Tight: 16, VeNCrypt: 19 } as const;
/** VeNCrypt subtypes (rfbproto). Only Plain is ever chosen; the TLS and X.509 subtypes are deferred. */
export const VeNCryptSubtype = { Plain: 256, TLSNone: 257, TLSVnc: 258, TLSPlain: 259, X509None: 260, X509Vnc: 261, X509Plain: 262 } as const;

export interface HandshakeOptions {
  /**
   * Returns the VNC password when one is configured. Called only when VncAuth is chosen, so the
   * value is revealed at the last moment. Absent: security type None.
   */
  password?: () => string;
  /**
   * VeNCrypt Plain credentials (§8.1.2 step 5), used when VncAuth is not possible. Plain sends them in
   * clear inside the stream, so it is chosen only when the stream's outer TLS is 'verified'; over any
   * other stream it is refused whatever the caller asks for.
   */
  plain?: () => { username: string; password: string };
  /** ClientInit shared flag (§8.1.2 step 7). Default true: do not disconnect a person's viewer. */
  shared: boolean;
  signal?: AbortSignal;
}

export interface ServerInit {
  version: string;                  // as announced: "003.008"
  security: 'None' | 'VncAuth' | 'VeNCrypt Plain';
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

  // 3. Choice: VncAuth when a password is given and offered; else VeNCrypt Plain when credentials are
  // given, offered, and the outer TLS is verified; with neither kind of credential, None.
  const plainAllowed = stream.outerTls === 'verified';
  let want: number;
  if (!opts.password && !opts.plain) {
    want = SecurityType.None;
    if (!offered.includes(want)) throw mismatch(offered, 'None (1)', stream.outerTls);
  } else if (opts.password && offered.includes(SecurityType.VncAuth)) {
    want = SecurityType.VncAuth;
  } else if (opts.plain && offered.includes(SecurityType.VeNCrypt) && plainAllowed) {
    want = SecurityType.VeNCrypt;
  } else {
    if (opts.plain && offered.includes(SecurityType.VeNCrypt) && !plainAllowed) {
      throw new RfbError('AUTH_FAILED', 'security_mismatch',
        `the VNC server offers security types ${offered.map(describeType).join(', ')}; VeNCrypt Plain would send the credentials in clear, and it is refused because the TLS connection underneath is ${stream.outerTls === 'none' ? 'not encrypted' : 'not verified'}`,
        { offered, outerTls: stream.outerTls, phase: 'security' });
    }
    const wanted = [opts.password ? 'VncAuth (2)' : '', opts.plain ? 'VeNCrypt Plain (19/256)' : ''].filter(Boolean).join(' or ');
    throw mismatch(offered, wanted, stream.outerTls);
  }
  await stream.write(Uint8Array.of(want));

  // 4. VncAuth: 16-byte challenge, DES response.
  if (want === SecurityType.VncAuth) {
    const challenge = await reader.bytes(16, signal);
    await stream.write(vncAuthResponse(opts.password!(), challenge));
  }

  // 5. VeNCrypt 0.2, subtype Plain.
  if (want === SecurityType.VeNCrypt) await veNCryptPlain(reader, opts.plain!, offered, signal);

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
  const security = want === SecurityType.VncAuth ? 'VncAuth' : want === SecurityType.VeNCrypt ? 'VeNCrypt Plain' : 'None';
  return { version, security, width, height, pixelFormat, name };
}

/**
 * VeNCrypt (rfbproto): the server announces its version, the client answers 0.2, the server acks with
 * 0, lists its subtypes as u32, the client picks Plain (256), the server accepts with 1. Then u32
 * lengths and the bytes of user name and password. The SecurityResult follows as for every type.
 */
async function veNCryptPlain(reader: StreamReader, creds: () => { username: string; password: string }, offered: number[], signal?: AbortSignal): Promise<void> {
  const stream = reader.stream;
  const major = await reader.u8(signal);
  const minor = await reader.u8(signal);
  if (major !== 0 || minor < 2) {
    throw new RfbError('PROTOCOL_ERROR', 'vencrypt_version', `the VNC server speaks VeNCrypt ${major}.${minor}; this client needs 0.2`, { vencrypt: `${major}.${minor}`, phase: 'security' });
  }
  await stream.write(Uint8Array.of(0, 2));
  const ack = await reader.u8(signal);
  if (ack !== 0) {
    throw new RfbError('AUTH_FAILED', 'security_mismatch', 'the VNC server refused VeNCrypt version 0.2', { offered, phase: 'security' });
  }
  const n = await reader.u8(signal);
  const subtypes: number[] = [];
  for (let i = 0; i < n; i++) subtypes.push(await reader.u32(signal));
  if (!subtypes.includes(VeNCryptSubtype.Plain)) {
    throw new RfbError('AUTH_FAILED', 'security_mismatch',
      `the VNC server offers VeNCrypt subtypes ${subtypes.join(', ')}, but not Plain (256)`, { offered, vencryptSubtypes: subtypes, phase: 'security' });
  }
  const pick = new Uint8Array(4);
  new DataView(pick.buffer).setUint32(0, VeNCryptSubtype.Plain);
  await stream.write(pick);
  const accepted = await reader.u8(signal);
  if (accepted !== 1) {
    throw new RfbError('AUTH_FAILED', 'security_mismatch', 'the VNC server did not accept the VeNCrypt Plain subtype', { offered, vencryptSubtypes: subtypes, phase: 'security' });
  }
  const { username, password } = creds();
  const user = new TextEncoder().encode(username);
  const pass = new TextEncoder().encode(password);
  const msg = new Uint8Array(8 + user.length + pass.length);
  const v = new DataView(msg.buffer);
  v.setUint32(0, user.length);
  v.setUint32(4, pass.length);
  msg.set(user, 8);
  msg.set(pass, 8 + user.length);
  await stream.write(msg);
}

function mismatch(offered: number[], wanted: string, outerTls: string): RfbError {
  return new RfbError('AUTH_FAILED', 'security_mismatch',
    `the VNC server offers security types ${offered.map(describeType).join(', ')}, but this target is configured for ${wanted}`,
    { offered, wanted, outerTls, phase: 'security' });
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
