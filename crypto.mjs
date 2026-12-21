// One shared secret, two derived keys (HKDF-SHA256): AES-256-GCM sealing and HMAC request signing.
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';

const key = (info) => Buffer.from(hkdfSync('sha256', Buffer.from(process.env.LAB_SECRET ?? '', 'hex'), 'hollowwatch-lab', info, 32));

export const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export function seal(obj) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key('enc'), iv);
  const ct = Buffer.concat([c.update(JSON.stringify(obj)), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

export function open(sealed) {
  const raw = Buffer.from(sealed, 'base64');
  const d = createDecipheriv('aes-256-gcm', key('enc'), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString());
}

/** Headers for a signed product request. `body` is the exact object that will be sent ({} when none). */
export function sign(body = {}) {
  const ts = Date.now();
  const sig = createHmac('sha256', key('mac')).update(JSON.stringify(body) + ts).digest('hex');
  return { 'x-lab-sig': sig, 'x-lab-ts': String(ts) };
}
