/**
 * Lexeme-preserving JSON reader (spec §7 step 3, §8): numbers keep their exact source text, so an invoice
 * `pay_amount` such as 12.345678901234567890 never passes through a 64-bit float. Numbers come back as
 * `JsonNumber` objects; `numText()` and `asDecimalString()` read them. Strict: rejects anything JSON.parse rejects,
 * plus duplicate keys and nesting deeper than 64.
 */

/** A JSON number with its original text. */
export class JsonNumber {
  constructor(readonly text: string) {}
  toJSON(): string {
    return this.text;
  }
}

export type LosslessValue = null | boolean | string | JsonNumber | LosslessValue[] | { [k: string]: LosslessValue };

const NUM = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/** Parses JSON text keeping every number's lexeme. Throws SyntaxError on bad input. */
export function parseLossless(text: string): LosslessValue {
  let i = 0;
  const fail = (what: string): never => {
    throw new SyntaxError(`${what} at ${String(i)}`);
  };
  const ws = () => {
    while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
  };
  const str = (): string => {
    if (text[i] !== '"') fail("expected string");
    i++;
    let out = "";
    for (;;) {
      if (i >= text.length) fail("unterminated string");
      const ch = text[i] ?? "";
      if (ch === '"') {
        i++;
        return out;
      }
      if (ch < " ") fail("control character in string");
      if (ch === "\\") {
        const e = text[i + 1] ?? "";
        const map: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
        if (e === "u") {
          const hex = text.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("bad unicode escape");
          out += String.fromCharCode(parseInt(hex, 16));
          i += 6;
        } else if (e in map) {
          out += map[e] ?? "";
          i += 2;
        } else fail("bad escape");
      } else {
        out += ch;
        i++;
      }
    }
  };
  const value = (depth: number): LosslessValue => {
    if (depth > 64) fail("nesting too deep");
    ws();
    const ch = text[i];
    if (ch === "{") {
      i++;
      const obj: Record<string, LosslessValue> = Object.create(null) as Record<string, LosslessValue>;
      ws();
      if (text[i] === "}") {
        i++;
        return obj;
      }
      for (;;) {
        ws();
        const k = str();
        if (Object.prototype.hasOwnProperty.call(obj, k)) fail("duplicate key");
        ws();
        if (text[i] !== ":") fail("expected colon");
        i++;
        obj[k] = value(depth + 1);
        ws();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "}") {
          i++;
          return obj;
        }
        fail("expected , or }");
      }
    }
    if (ch === "[") {
      i++;
      const arr: LosslessValue[] = [];
      ws();
      if (text[i] === "]") {
        i++;
        return arr;
      }
      for (;;) {
        arr.push(value(depth + 1));
        ws();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "]") {
          i++;
          return arr;
        }
        fail("expected , or ]");
      }
    }
    if (ch === '"') return str();
    if (text.startsWith("true", i)) return (i += 4), true;
    if (text.startsWith("false", i)) return (i += 5), false;
    if (text.startsWith("null", i)) return (i += 4), null;
    NUM.lastIndex = i;
    const m = NUM.exec(text);
    if (!m) return fail("unexpected token");
    i += m[0].length;
    return new JsonNumber(m[0]);
  };
  const v = value(0);
  ws();
  if (i !== text.length) fail("trailing data");
  return v;
}

/** A plain decimal string for an amount field (number lexeme or numeric string); null if it is not one. */
export function asDecimalString(v: LosslessValue | undefined): string | null {
  const t = v instanceof JsonNumber ? v.text : typeof v === "string" ? v : null;
  return t !== null && /^\d{1,30}(\.\d{1,30})?$/.test(t) ? t : null;
}

/** Reads a field of an object value; undefined when `v` is not an object or lacks it. */
export function field(v: LosslessValue | undefined, key: string): LosslessValue | undefined {
  if (v === null || v === undefined || typeof v !== "object" || Array.isArray(v) || v instanceof JsonNumber) return undefined;
  return Object.prototype.hasOwnProperty.call(v, key) ? v[key] : undefined;
}

/** A string field, or undefined. */
export const strField = (v: LosslessValue | undefined, key: string): string | undefined => {
  const f = field(v, key);
  return typeof f === "string" ? f : undefined;
};
