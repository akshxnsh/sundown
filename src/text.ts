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
  const tail = /(\d+):(\d+):\s*(.*)$/y;
  for (let i = s.indexOf(":", 1); i > 0; i = s.indexOf(":", i + 1)) {
    tail.lastIndex = i + 1;
    const m = tail.exec(s);
    if (m) return { file: s.slice(0, i), line: m[1]!, message: m[3]! };
  }
  return null;
}
