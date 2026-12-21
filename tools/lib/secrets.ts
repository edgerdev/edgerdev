/// Secret patterns (playbook 07b §3). Used by the CI secrets check and by the publish script.
/// Known keys are built from halves so this file never contains them whole.

export const SECRET_PATTERNS: { what: string; re: RegExp }[] = [
  { what: "a PEM private key", re: new RegExp(["-----BEGIN [A-Z ]*PRIV", "ATE KEY-----"].join("")) },
  { what: "a GitHub token", re: /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { what: "a Telegram bot token", re: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/ },
  { what: "a labelled private key", re: /(private[_ ]?key|secret[_ ]?key|PRIVATE_KEY)\s*[:=]\s*["']?(0x)?[0-9a-fA-F]{64}\b/i },
  { what: "a mnemonic", re: /\b(mnemonic|seed phrase)\s*[:=]\s*["']?([a-z]+\s+){11,23}[a-z]+/i },
  { what: "an encrypted keystore", re: /"ciphertext"\s*:\s*"[0-9a-f]{32,}"/ },
  { what: "an AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { what: "a live izipay key", re: new RegExp(["izpk", "_live_", "[A-Za-z0-9]{8,}"].join("")) },
  { what: "a well-known anvil key", re: new RegExp(["ac0974bec39a17e36ba4a6b4d238ff94", "4bacb478cbed5efcae784d7bf4f2ff80"].join("")) },
  { what: "a filled secret setting", re: /^\s*(ASTER_SIGNER_PRIVATE_KEY|AGENT_KEY_ENCRYPTION_SECRET|ONEINCH_API_KEY|X_BEARER_TOKEN|IZIPAY_API_KEY|IZIPAY_API_SECRET|IZIPAY_WEBHOOK_SECRET|CARD_DATA_ENC_KEY|RELAY_API_KEY)[ \t]*=[ \t]*\S+/m },
];

/// Files that must never be tracked or published (only .env.example is allowed).
export const SECRET_FILES = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12|pfx)|id_[a-z0-9_]+|alerts\.env)$/;

export function secretFindings(path: string, text: string): string[] {
  const out: string[] = [];
  // nosemgrep: ajinabraham.njsscan.dos.regex_dos.regex_dos -- fixed, linear regexes built in this repo; input is our own files
  if (SECRET_FILES.test(path) && !path.endsWith(".env.example")) out.push(`${path}: a secrets file`);
  for (const p of SECRET_PATTERNS) if (p.re.test(text)) out.push(`${path}: ${p.what}`);
  return out;
}
