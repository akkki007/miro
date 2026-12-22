import { esc } from "./reportTheme.ts";

export interface DiffLine {
  kind: "add" | "del" | "ctx" | "hunk";
  text: string;
  /** Line number in the new file (old file for a removed line). */
  no?: number;
}

export interface DiffFile {
  path: string;
  lines: DiffLine[];
  added: number;
  removed: number;
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/;
const HEADER_PREFIXES = ["index ", "--- ", "new file mode", "deleted file mode", "old mode", "new mode", "similarity index", "rename from", "rename to", "Binary files"];

interface ParseState {
  files: DiffFile[];
  file?: DiffFile;
  /** True between a file header and its first hunk, where "---" and "+++" are headers, not content. */
  inHeader: boolean;
  oldNo: number;
  newNo: number;
}

function startFile(state: ParseState, path: string): void {
  state.file = { path, lines: [], added: 0, removed: 0 };
  state.files.push(state.file);
  state.inHeader = true;
}

function readHeader(state: ParseState, line: string): boolean {
  if (line.startsWith("diff --git ")) {
    startFile(state, / b\/(.+)$/.exec(line)?.[1] ?? "");
    return true;
  }
  if (line.startsWith("+++ ") && (state.inHeader || !state.file)) {
    const path = line.slice(4).replace(/^b\//, "").trim();
    if (!state.file) startFile(state, path);
    else if (path !== "/dev/null") state.file.path = path;
    return true;
  }
  return (state.inHeader || !state.file) && HEADER_PREFIXES.some((p) => line.startsWith(p));
}

function readHunkLine(file: DiffFile, state: ParseState, line: string): void {
  const sign = line[0];
  const text = line.slice(1);
  if (sign === "+") {
    file.lines.push({ kind: "add", text, no: state.newNo++ });
    file.added++;
  } else if (sign === "-") {
    file.lines.push({ kind: "del", text, no: state.oldNo++ });
    file.removed++;
  } else if (sign === " ") {
    file.lines.push({ kind: "ctx", text, no: state.newNo++ });
    state.oldNo++;
  }
}

/** Parses a unified git diff into files with numbered lines. */
export function parseDiff(diff: string): DiffFile[] {
  const state: ParseState = { files: [], inHeader: false, oldNo: 0, newNo: 0 };
  for (const line of diff.split(/\r?\n/)) {
    if (readHeader(state, line)) continue;
    const file = state.file;
    if (!file) continue;
    const hunk = HUNK.exec(line);
    if (hunk) {
      state.inHeader = false;
      state.oldNo = Number(hunk[1]);
      state.newNo = Number(hunk[2]);
      file.lines.push({ kind: "hunk", text: hunk[3] ?? "" });
      continue;
    }
    if (!state.inHeader) readHunkLine(file, state, line);
  }
  return files(state);
}

const files = (state: ParseState) => state.files.filter((f) => f.lines.length > 0);

const SIGN: Record<DiffLine["kind"], string> = { add: "+", del: "−", ctx: " ", hunk: "⋯" };

const lineHtml = (l: DiffLine): string =>
  `<div class="ln ${l.kind}"><span class="no">${l.no ?? ""}</span><span class="sg">${SIGN[l.kind]}</span><span>${esc(l.kind === "hunk" ? l.text.trim() : l.text)}</span></div>`;

/** A diff as numbered, coloured lines per file. Very long diffs are cut, with a note. */
export function diffHtml(diff: string | undefined, maxLines = 70): string {
  const parsed = parseDiff(diff ?? "");
  if (parsed.length === 0) return `<div class="pad empty">No diff was recorded for this fix.</div>`;
  let budget = maxLines;
  return parsed
    .map((f) => {
      const shown = f.lines.slice(0, Math.max(0, budget));
      budget -= shown.length;
      const cut = f.lines.length - shown.length;
      return `<div class="diff"><div class="dfile"><span>${esc(f.path)}</span><span class="n"><span class="a">+${f.added}</span> <span class="d">−${f.removed}</span></span></div><div class="code"><div class="lines">${shown.map(lineHtml).join("")}</div>${cut > 0 ? `<div class="more">${cut} more line${cut === 1 ? "" : "s"} on the branch</div>` : ""}</div></div>`;
    })
    .join("");
}
