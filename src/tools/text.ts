/**
 * Small string helpers written as plain loops, so they run in linear time on any input
 * (the regular expressions they replace could backtrack on long inputs).
 */

/** Removes every leading and trailing `ch` (one character): trimChar("--a-b--", "-") is "a-b". */
export function trimChar(text: string, ch: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === ch) start++;
  while (end > start && text[end - 1] === ch) end--;
  return text.slice(start, end);
}

/** Removes every trailing `ch` (one character): trimEndChar("https://x//", "/") is "https://x". */
export function trimEndChar(text: string, ch: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === ch) end--;
  return text.slice(0, end);
}

/**
 * The body of the first ``` fenced block, without a leading `json` tag, trimmed;
 * undefined when there is no complete fence.
 */
export function fencedBlock(text: string): string | undefined {
  const open = text.indexOf("```");
  if (open < 0) return undefined;
  const close = text.indexOf("```", open + 3);
  if (close < 0) return undefined;
  let body = text.slice(open + 3, close);
  if (body.slice(0, 4).toLowerCase() === "json") body = body.slice(4);
  return body.trim();
}

/**
 * One line that is safe to log: line breaks and other control characters become spaces,
 * so text from a request or a remote server cannot forge extra log lines.
 */
export function logSafe(value: unknown): string {
  return String(value).replace(/[\p{Cc}\u2028\u2029]/gu, " ");
}
