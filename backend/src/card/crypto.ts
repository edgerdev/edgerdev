/**
 * AES-256-GCM for card-plane data at rest and the Apple Pay code in Redis (spec §5, §7, §8). The key comes from
 * CARD_DATA_ENC_KEY via scrypt, derived once. Every value gets a fresh IV and a 16-byte tag; `aad` binds a value
 * to its place (a code sealed for one card cannot be opened as another card's).
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";

const SALT = "edger-one/card-data/v1";
const VERSION = 1;

export type CardCrypto = { seal(plain: string | Buffer, aad: string): Buffer; open(blob: Buffer, aad: string): Buffer };

/** Builds the sealer for one key. Throws if the key is empty (callers answer 503 before this). */
export function cardCrypto(secret: string): CardCrypto {
  if (!secret) throw new Error("CARD_DATA_ENC_KEY is not set");
  const key = scryptSync(secret, SALT, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return {
    seal(plain, aad) {
      const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
      c.setAAD(Buffer.from(aad));
      const ct = Buffer.concat([c.update(typeof plain === "string" ? Buffer.from(plain, "utf8") : plain), c.final()]);
      return Buffer.concat([Buffer.from([VERSION]), iv, c.getAuthTag(), ct]);
    },
    open(blob, aad) {
      if (blob.length < 29 || blob[0] !== VERSION) throw new Error("not a sealed value");
      const d = createDecipheriv("aes-256-gcm", key, blob.subarray(1, 13), { authTagLength: 16 });
      d.setAAD(Buffer.from(aad));
      d.setAuthTag(blob.subarray(13, 29));
      return Buffer.concat([d.update(blob.subarray(29)), d.final()]);
    },
  };
}
