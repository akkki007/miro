/**
 * A small reader for JUnit XML reports (pytest --junitxml, Maven Surefire, Gradle). It only needs
 * <testcase> elements, their attributes and whether they hold <failure>, <error> or <skipped>,
 * so it scans tags by hand instead of pulling in an XML library.
 */

export interface JUnitCase {
  name: string;
  classname: string;
  /** Present in pytest's xunit1 reports. */
  file?: string;
  timeSec: number;
  status: "passed" | "failed" | "skipped";
  /** The failure or error message, then its text body. */
  message?: string;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ref: string) => {
    if (ref.startsWith("#x") || ref.startsWith("#X")) return String.fromCodePoint(Number.parseInt(ref.slice(2), 16));
    if (ref.startsWith("#")) return String.fromCodePoint(Number.parseInt(ref.slice(1), 10));
    return ENTITIES[ref.toLowerCase()] ?? whole;
  });
}

/** Attributes of one start tag, e.g. ` name="a" time="0.1"`. */
export function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const isNameChar = (c: string | undefined) => c !== undefined && /[\w:.-]/.test(c);
  const isSpace = (c: string | undefined) => c !== undefined && /\s/.test(c);
  let i = 0;
  // A plain scan (name, `=`, quoted value) so long tags never cause backtracking.
  while (i < tag.length) {
    if (!isNameChar(tag[i])) {
      i++;
      continue;
    }
    let j = i;
    while (isNameChar(tag[j])) j++;
    const name = tag.slice(i, j);
    while (isSpace(tag[j])) j++;
    if (tag[j] !== "=") {
      i = j;
      continue;
    }
    j++;
    while (isSpace(tag[j])) j++;
    const quote = tag[j];
    if (quote !== '"' && quote !== "'") {
      i = j;
      continue;
    }
    const close = tag.indexOf(quote, j + 1);
    if (close < 0) {
      i = j + 1;
      continue;
    }
    attrs[name] = decodeXml(tag.slice(j + 1, close));
    i = close + 1;
  }
  return attrs;
}

/** Strips a CDATA wrapper and decodes entities. */
function textOf(body: string): string {
  const cdata = body.indexOf("<![CDATA[");
  if (cdata !== -1) {
    const end = body.indexOf("]]>", cdata);
    return body.slice(cdata + 9, end === -1 ? undefined : end);
  }
  return decodeXml(body);
}

/** The first child element named `name` in `body`: its attributes and text, or null. */
function child(body: string, name: string): { attrs: Record<string, string>; text: string } | null {
  let from = 0;
  while (from < body.length) {
    const start = body.indexOf(`<${name}`, from);
    if (start === -1) return null;
    const after = body[start + name.length + 1];
    if (after !== undefined && !/[\s/>]/.test(after)) {
      from = start + 1;
      continue;
    }
    const close = body.indexOf(">", start);
    if (close === -1) return null;
    const tag = body.slice(start + name.length + 1, close);
    const attrs = parseAttributes(tag);
    if (tag.trimEnd().endsWith("/")) return { attrs, text: "" };
    const endTag = body.indexOf(`</${name}>`, close);
    return { attrs, text: textOf(body.slice(close + 1, endTag === -1 ? undefined : endTag)) };
  }
  return null;
}

/** Every <testcase> in a JUnit XML document, in report order. */
export function parseJUnitXml(xml: string): JUnitCase[] {
  const cases: JUnitCase[] = [];
  let from = 0;
  for (;;) {
    const start = xml.indexOf("<testcase", from);
    if (start === -1) break;
    const close = xml.indexOf(">", start);
    if (close === -1) break;
    const tag = xml.slice(start + "<testcase".length, close);
    const selfClosing = tag.trimEnd().endsWith("/");
    let body = "";
    from = close + 1;
    if (!selfClosing) {
      const end = xml.indexOf("</testcase>", close);
      body = xml.slice(close + 1, end === -1 ? undefined : end);
      from = end === -1 ? xml.length : end + "</testcase>".length;
    }

    const attrs = parseAttributes(tag);
    const failure = child(body, "failure") ?? child(body, "error");
    const skipped = child(body, "skipped");
    const item: JUnitCase = {
      name: attrs.name ?? "",
      classname: attrs.classname ?? "",
      timeSec: Number(attrs.time) || 0,
      status: failure ? "failed" : skipped ? "skipped" : "passed",
    };
    if (attrs.file) item.file = attrs.file;
    if (failure) {
      const message = [failure.attrs.message, failure.text.trim()].filter(Boolean).join("\n");
      if (message) item.message = message;
    }
    cases.push(item);
  }
  return cases;
}
