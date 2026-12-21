/// README checks (playbook 03, README standard): every relative link points at a file or folder that exists in
/// the copy it ships in, every #anchor matches a heading, every badge workflow exists, every H2 is in Contents,
/// and no long dash. The private README is checked against the repository, the public one against the export.

/// GitHub's heading anchor: lower case, punctuation dropped (letters, digits, spaces, _ and - kept), spaces to -.
export function slug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[`*]/g, "")
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .replace(/ /g, "-");
}

/// Headings outside fenced code blocks, as [level, text].
export function headings(text: string): [number, string][] {
  const out: [number, string][] = [];
  let fence = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("```")) fence = !fence;
    else if (!fence && line.startsWith("#")) {
      const level = line.length - line.replace(/^#+/, "").length;
      if (level <= 6 && line[level] === " ") out.push([level, line.slice(level + 1)]);
    }
  }
  return out;
}

/// Link targets of [text](target) outside fenced code blocks.
export function links(text: string): string[] {
  const out: string[] = [];
  let fence = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("```")) fence = !fence;
    else if (!fence) for (const m of line.matchAll(/\]\(([^)\s]+)\)/g)) out.push(m[1]!);
  }
  return out;
}

/// `has(path)` answers whether a file or a folder exists in the copy the README ships in.
export function readmeFindings(name: string, text: string, has: (path: string) => boolean): string[] {
  const problems: string[] = [];
  const anchors = new Set(headings(text).map(([, h]) => slug(h)));
  for (const target of links(text)) {
    if (/^[a-z]+:/i.test(target)) continue;
    const hash = target.indexOf("#");
    const file = (hash < 0 ? target : target.slice(0, hash)).replace(/^\.\//, "").replace(/\/$/, "");
    const anchor = hash < 0 ? "" : target.slice(hash + 1);
    if (file && !has(file)) problems.push(`${name}: link to ${file}, which is not in this copy`);
    if (!file && anchor && !anchors.has(anchor)) problems.push(`${name}: anchor #${anchor} matches no heading`);
  }
  for (const m of text.matchAll(/actions\/workflows\/([\w.-]+\.ya?ml)/g)) {
    if (!has(`.github/workflows/${m[1]}`)) problems.push(`${name}: badge workflow .github/workflows/${m[1]} does not exist`);
  }
  const h2 = headings(text).filter(([l, h]) => l === 2 && h !== "Contents").map(([, h]) => slug(h));
  const contents = text.split("## Contents")[1]?.split("\n## ")[0] ?? "";
  for (const a of h2) if (!contents.includes(`(#${a})`)) problems.push(`${name}: section #${a} is missing from Contents`);
  if (text.includes("\u2014")) problems.push(`${name}: long dash`);
  return problems;
}

/// A `has` for a file list: a path is there when it is a file of the list or a folder holding one.
export function inList(files: string[]): (path: string) => boolean {
  const set = new Set(files);
  return (p) => set.has(p) || files.some((f) => f.startsWith(`${p}/`));
}
