/**
 * Removes network addresses and secrets from text bound for a ticket (SUPPORT_ROADMAP "Data
 * handling"). It errs towards removing: a four-part firmware version looks like an IP address.
 */
const RULES: [RegExp, string][] = [
  // Sign-ins inside a URL, before the address rules split it up.
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s\/@]+@/gi, "$1[removed]@"],
  // JSON, where a quoted value can hold spaces.
  [/("(?:[\w-]*[_-])?(?:password|passwd|passphrase|pin|secret|token|api[ _-]?key)"\s*:\s*)(?:"(?:[^"\\]|\\.)*"|[^\s,}\]]+)/gi, '$1"[removed]"'],
  [/\b(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2}|:\d{1,5})?\b/g, "[address removed]"],
  [/\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/gi, "[address removed]"],
  [/\b(?:[0-9a-f]{4}\.){2}[0-9a-f]{4}\b/gi, "[address removed]"],
  // IPv6: at least three groups and either `::` or all eight, so times like 10:30:00 are kept.
  [/(?<![\w:])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,6}(?::[0-9a-f]{1,4}){1,6})(?![\w:])/gi, "[address removed]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [removed]"],
  [/\b(password|passwd|passphrase|pin|secret|token|api[ _-]?key)(\s*(?:[:=]|\bis\b)\s*)\S+/gi, "$1$2[removed]"],
];

export function scrub(text: string): string {
  return RULES.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);
}
