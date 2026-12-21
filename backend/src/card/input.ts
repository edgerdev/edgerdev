/**
 * Input rules for the card plane (spec §8): cardholder data is an email and a display name only, bounded and
 * class-checked (no control characters, letters required, no KYC fields); invoice URLs must be https, without
 * userinfo, on izipay.me or nowpayments.io.
 */

// eslint-disable-next-line no-control-regex -- the point of this pattern is to find control and invisible characters
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;

/** A trimmed, lower-cased email, or null. Max 254 characters, one @, a dotted domain. */
export function cleanEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v.length < 6 || v.length > 254 || CONTROL.test(v)) return null;
  return /^[a-z0-9._%+-]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,24}$/.test(v) ? v : null;
}

/** A display name: 2 to 26 characters (card embossing length), letters required; letters, spaces, . ' - only. */
export function cleanCardholderName(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 200 || CONTROL.test(raw)) return null;
  const v = raw.normalize("NFC").replace(/ +/g, " ").trim();
  if (v.length < 2 || v.length > 26) return null;
  if (!/\p{L}/u.test(v)) return null;
  return /^[\p{L}\p{M} .'-]+$/u.test(v) ? v : null;
}

const INVOICE_HOSTS = ["izipay.me", "nowpayments.io"];

/** True for an https invoice URL on izipay.me or nowpayments.io (or a subdomain), no userinfo, default port. */
export function isAllowedInvoiceUrl(raw: unknown): boolean {
  if (typeof raw !== "string" || raw.length > 2048) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return false;
  const host = u.hostname.toLowerCase();
  return INVOICE_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}
