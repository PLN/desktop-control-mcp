// Self-signed test certificates built in process: a minimal DER writer, an EC P-256 key from
// node:crypto, and an ecdsa-with-SHA256 signature. No openssl binary, no files in the repository.
import crypto from 'node:crypto';

export interface TestCert {
  /** PEM of the certificate. */
  cert: string;
  /** PEM of the PKCS#8 private key. */
  key: string;
}

function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function tlv(tag: number, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
}
const seq = (...parts: Buffer[]) => tlv(0x30, Buffer.concat(parts));
const set = (...parts: Buffer[]) => tlv(0x31, Buffer.concat(parts));
const explicit = (n: number, body: Buffer) => tlv(0xa0 | n, body);

function int(bytes: Buffer): Buffer {
  let b = bytes;
  while (b.length > 1 && b[0] === 0 && (b[1]! & 0x80) === 0) b = b.subarray(1);
  if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}
function oid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number);
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (const p of parts.slice(2)) {
    const chunk: number[] = [p & 0x7f];
    for (let v = p >> 7; v > 0; v >>= 7) chunk.unshift((v & 0x7f) | 0x80);
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}
function utcTime(d: Date): Buffer {
  const p = (n: number) => String(n).padStart(2, '0');
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return tlv(0x17, Buffer.from(s, 'latin1'));
}
const name = (cn: string) => seq(set(seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from(cn, 'utf8')))));

/**
 * A self-signed leaf for 127.0.0.1 and localhost. `days` may be negative for an expired certificate.
 */
export function makeTestCert(opts: { commonName?: string; days?: number } = {}): TestCert {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const cn = opts.commonName ?? 'dcm-test';
  const now = Date.now();
  const days = opts.days ?? 30;
  // A negative `days` ended that many days ago, after one day of validity.
  const validity = days < 0
    ? seq(utcTime(new Date(now + (days - 1) * 86_400_000)), utcTime(new Date(now + days * 86_400_000)))
    : seq(utcTime(new Date(now - 3_600_000)), utcTime(new Date(now + days * 86_400_000)));
  const sigAlg = seq(oid('1.2.840.10045.4.3.2'));
  const san = seq(
    tlv(0x82, Buffer.from('localhost', 'latin1')),         // dNSName [2]
    tlv(0x87, Buffer.from([127, 0, 0, 1])),                 // iPAddress [7]
  );
  const extensions = explicit(3, seq(seq(oid('2.5.29.17'), tlv(0x04, san))));
  const tbs = seq(
    explicit(0, int(Buffer.from([2]))),
    int(crypto.randomBytes(12)),
    sigAlg,
    name(cn),
    validity,
    name(cn),
    publicKey.export({ type: 'spki', format: 'der' }),
    extensions,
  );
  const signature = crypto.sign('sha256', tbs, privateKey);
  const der = seq(tbs, sigAlg, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const b64 = der.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '');
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}
