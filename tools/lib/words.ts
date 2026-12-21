/// One full list everywhere, including CI (playbook 11 §2): the shared release list, the writing-tool names,
/// and the spec's own "never say" list (EDGER ONE Overview §8).
/// Every word is built from fragments so this file never flags itself.

const f = (...p: string[]) => p.join("");
const word = (w: string, re: string, flags = "i") => ({ word: w, re: new RegExp(re, flags) });

export type Rule = { word: string; re: RegExp };

/// The shared release list (playbook 11 §2).
export const SHARED: Rule[] = [
  word(f("yi", "eld"), `\\b${f("yi", "eld")}(s|ed|ing)?\\b`),
  word(f("A", "PY"), `\\b${f("a", "py")}\\b`),
  word(f("A", "PR"), `\\b${f("a", "pr")}\\b`),
  word(f("ea", "rn"), `\\b${f("ea", "rn")}(s|ed|ing|ings)?\\b`),
  word(f("ret", "urns"), `\\b${f("ret", "urns")}\\b`),
  word(f("pass", "ive inc", "ome"), `\\b${f("pass", "ive")}\\s+${f("inc", "ome")}\\b`),
  word(f("guaran", "teed"), `\\b${f("guaran", "tee")}(d|s)?\\b`),
  word(f("risk-", "free"), `\\b${f("ri", "sk")}[\\s-]*${f("fr", "ee")}\\b`),
  word(f("sa", "fe"), `\\b${f("sa", "fe")}(ly|ty)?\\b`),
  word(f("investment ", "club"), `\\b${f("invest", "ment")}\\s+${f("cl", "ub")}\\b`),
  word(f("fu", "nd"), `\\b${f("fu", "nd")}(s|ed|ing)?\\b`),
  word(f("ba", "nk acc", "ount"), `\\b${f("ba", "nk")}\\s+${f("acc", "ount")}\\b`),
  word(f("part", "ner"), `\\b${f("part", "ner")}(s|ship|ships|ed|ing)?\\b`),
  word(f("offi", "cial"), `\\b${f("offi", "cial")}(ly)?\\b`),
  word(f("lea", "rn"), `\\b${f("lea", "rn")}(s|ed|ing)?\\b`),
  word(f("aud", "ited"), `\\b${f("aud", "ited")}\\b`),
  word(f("pro", "fit"), `\\b${f("pro", "fit")}(s|able)?\\b`),
  word(f("perfor", "mance"), `\\b${f("perfor", "mance")}\\b`),
  word(f("inc", "ome"), `\\b${f("inc", "ome")}\\b`),
  word(f("passkey-", "only"), `\\b${f("pass", "key")}[\\s-]${f("on", "ly")}\\b`),
];

/// EDGER ONE Overview §8 "Never say", on top of the shared list.
export const SPEC: Rule[] = [
  word(f("anony", "mous"), `\\b${f("anony", "mous")}(ly)?\\b`),
  word(f("untrace", "able"), `\\b${f("untrace", "able")}\\b`),
  word(f("no-K", "YC card"), `\\bno[\\s-]*${f("k", "yc")}\\s+card`),
  word(f("ba", "nk"), `\\b${f("ba", "nk")}(s|ing)?\\b`),
  word(f("depo", "sit"), `\\b${f("depo", "sit")}(s|ed|ing)?\\b`),
  word(f("sav", "ings"), `\\b${f("sav", "ings")}\\b`),
  word(f("inter", "est"), `\\b${f("inter", "est")}\\b`),
  word(f("best ", "price"), `\\b${f("be", "st")}\\s+${f("pri", "ce")}s?\\b`),
  word(f("lowest ", "fees"), `\\b${f("low", "est")}\\s+${f("fe", "es")}\\b`),
  word(f("the ", "first"), `\\b(the\\s+)?${f("fir", "st")}\\s+(ever|to|perps?|terminal|dex|card|non-custodial)\\b`),
];

/// Never anywhere: names of writing tools or assistants, and attribution lines (playbook 01 §1.4).
export const TOOL_NAMES: Rule[] = [
  word(f("Cla", "ude"), `\\b${f("cla", "ude")}\\b`),
  word(f("Anthr", "opic"), `\\b${f("anthr", "opic")}\\b`),
  word(f("A", "I"), `\\b${f("A", "I")}\\b`, ""),
  word(f("assis", "tant"), `\\b${f("assis", "tant")}\\b`),
  word(f("Chat", "GPT"), `\\b${f("chat", "-?", "gpt")}\\b`),
  word(f("Ope", "nA", "I"), `\\b${f("ope", "n-?a", "i")}\\b`),
  word(f("Co", "pilot"), `\\b${f("co", "pilot")}\\b`),
  word(f("Co-Auth", "ored-By"), f("co-auth", "ored-by")),
  word(f("Generated", " with"), f("gener", "ated\\s+with")),
];

/// The owner's personal account must never appear in this project (setup brief §3).
export const PERSONAL: Rule[] = [word(f("Dev", "Goody"), f("dev", "goody"))];

export const ALL: Rule[] = [...SHARED, ...SPEC, ...TOOL_NAMES, ...PERSONAL];

export function wordHits(text: string, rules: Rule[] = ALL): string[] {
  // nosemgrep: ajinabraham.njsscan.dos.regex_dos.regex_dos -- fixed, linear regexes built in this repo; input is our own files
  return rules.filter((r) => r.re.test(text)).map((r) => r.word);
}
