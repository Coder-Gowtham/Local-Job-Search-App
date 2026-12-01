import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM. It also detects changes: altered data, or the wrong key, makes decryption fail instead of returning
 * something wrong. The fixed label stops a value encrypted for another purpose from being accepted here.
 */
const LABEL = Buffer.from('jobsearch:gmail-token:v1');

export const isValidKey = (hexKey: string) => /^[0-9a-f]{64}$/i.test(hexKey);

export function encrypt(text: string, hexKey: string): string {
  const iv = randomBytes(12); // must be different for every encryption with the same key
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(hexKey, 'hex'), iv).setAAD(LABEL);
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return ['v1', iv, cipher.getAuthTag(), data].map((p) => (typeof p === 'string' ? p : p.toString('base64url'))).join('.');
}

/** Throws if the key is wrong or the data was changed. */
export function decrypt(stored: string, hexKey: string): string {
  const [version, iv, tag, data] = stored.split('.');
  if (version !== 'v1' || !iv || !tag || !data) throw new Error('Unknown encrypted format');
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(hexKey, 'hex'), Buffer.from(iv, 'base64url'), { authTagLength: 16 })
    .setAAD(LABEL)
    .setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
}
