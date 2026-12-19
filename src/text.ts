/** Linear-time string helpers used instead of backtracking-prone regexes. */

/** Remove every trailing character that is in `chars`. */
export function trimEndChars(s: string, chars: string): string {
  let end = s.length;
  while (end > 0 && chars.includes(s[end - 1]!)) end--;
  return s.slice(0, end);
}

/** Remove every leading character that is in `chars`. */
export function trimStartChars(s: string, chars: string): string {
  let start = 0;
  while (start < s.length && chars.includes(s[start]!)) start++;
  return s.slice(start);
}

/** Remove every `[log ...]` tag together with the whitespace before it. */
export function stripLogTags(s: string): string {
  let out = "";
  let pos = 0;
  for (;;) {
    const open = s.indexOf("[log ", pos);
    const close = open < 0 ? -1 : s.indexOf("]", open + 5);
    if (close < 0) return out + s.slice(pos);
    let end = open;
    while (end > pos && /\s/.test(s[end - 1]!)) end--;
    out += s.slice(pos, end);
    pos = close + 1;
  }
}

/** Parse `file:line:col: message`; the file is the shortest prefix followed by `:digits:digits:`. */
export function parseFileLineCol(s: string): { file: string; line: string; message: string } | null {
  const digitsEnd = (from: number): number => {
    let e = from;
    while (e < s.length && s.charCodeAt(e) >= 48 && s.charCodeAt(e) <= 57) e++;
    return e;
  };
  for (let i = s.indexOf(":", 1); i > 0; i = s.indexOf(":", i + 1)) {
    const lineEnd = digitsEnd(i + 1);
    if (lineEnd === i + 1 || s[lineEnd] !== ":") continue;
    const colEnd = digitsEnd(lineEnd + 1);
    if (colEnd === lineEnd + 1 || s[colEnd] !== ":") continue;
    let msgStart = colEnd + 1;
    while (msgStart < s.length && /\s/.test(s[msgStart]!)) msgStart++;
    if (/[\n\r\u2028\u2029]/.test(s.slice(colEnd + 1))) continue;
    return { file: s.slice(0, i), line: s.slice(i + 1, lineEnd), message: s.slice(msgStart) };
  }
  return null;
}
