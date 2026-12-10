const secretPatterns = [
  /\bbearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g,
  /(?:["'](?:password|token|api_key)["']|\b(?:password|token|api_key))\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}\]]+)/gi,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\b(?:ghp_|github_pat_)[A-Za-z0-9_]+/g,
  /\b\d{6,16}:[A-Za-z0-9_-]{30,}\b/g,
  /(?<![A-Za-z0-9_./\\:+-])[a-fA-F0-9]{41,}(?![A-Za-z0-9_./\\:+=-])/g,
];

const tokenPattern = /(?<![A-Za-z0-9_./\\:+-])[A-Za-z0-9_-]{40,}={0,2}(?![A-Za-z0-9_./\\:+=-])/g;
const fields = ["host", "component", "owner", "title", "description", "next_step", "evidence_tail", "origin", "reproduce", "runbook", "project", "repo", "body", "thread_key", "link"] as const;
type Redactable = Partial<Record<(typeof fields)[number], string | undefined>>;

export function redactText(value: string): string {
  let text = value;
  for (const pattern of secretPatterns) text = text.replace(pattern, "[redacted]");
  return text.replace(tokenPattern, (token) => /[A-Za-z]/.test(token) && /\d/.test(token) ? "[redacted]" : token);
}

export function redactLinks<T extends { label: string; url: string }>(links: T[]): { links: T[]; changed: boolean } {
  let changed = false;
  const masked = links.map((link) => {
    const label = redactText(link.label);
    const url = redactText(link.url);
    if (label !== link.label || url !== link.url) changed = true;
    return { ...link, label, url };
  });
  return { links: masked, changed };
}

export function redactEvent<T extends Redactable>(event: T): { event: T; fields: string[] } {
  const masked = { ...event };
  const changed: string[] = [];
  for (const field of fields) {
    const value = event[field];
    if (value === undefined) continue;
    const text = redactText(value);
    if (text !== value) {
      masked[field] = text;
      changed.push(field);
    }
  }
  return { event: masked, fields: changed };
}
