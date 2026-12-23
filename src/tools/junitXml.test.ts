import { describe, expect, test } from "vitest";
import { decodeXml, parseAttributes, parseJUnitXml } from "./junitXml.ts";

describe("JUnit XML reader", () => {
  test("decodes named and numeric entities", () => {
    expect(decodeXml("a &lt;b&gt; &amp; &quot;c&quot; &#39;d&#x27; &unknown;")).toBe(`a <b> & "c" 'd' &unknown;`);
  });

  test("reads single- and double-quoted attributes", () => {
    expect(parseAttributes(` name="add &amp; clear" time='0.5'`)).toEqual({ name: "add & clear", time: "0.5" });
  });

  test("reads attributes with spaces around = and skips malformed ones", () => {
    expect(parseAttributes(` a = "1" flag b=2 c="x=y 'z'" d="open`)).toEqual({ a: "1", c: "x=y 'z'" });
    expect(parseAttributes(` xml:lang="en" file.name='t.py' e=`)).toEqual({ "xml:lang": "en", "file.name": "t.py" });
  });

  test("stays fast on a long tag without values", () => {
    expect(parseAttributes(`${"a".repeat(100_000)} ${"b ".repeat(50_000)}`)).toEqual({});
  });

  test("maps failure and error to failed, skipped to skipped, and the rest to passed", () => {
    const cases = parseJUnitXml(`<testsuite>
      <testcase classname="a" name="ok" time="0.25"/>
      <testcase classname="a" name="bad"><failure message="boom">trace</failure></testcase>
      <testcase classname="a" name="crash"><error message="setup failed"/></testcase>
      <testcase classname="a" name="later"><skipped message="not now"/></testcase>
      <testcase classname="a" name="noisy"><system-out>failure is a word here</system-out></testcase>
    </testsuite>`);
    expect(cases.map((c) => [c.name, c.status, c.message])).toEqual([
      ["ok", "passed", undefined],
      ["bad", "failed", "boom\ntrace"],
      ["crash", "failed", "setup failed"],
      ["later", "skipped", undefined],
      ["noisy", "passed", undefined],
    ]);
    expect(cases[0]!.timeSec).toBe(0.25);
  });

  test("keeps CDATA text as written", () => {
    const [c] = parseJUnitXml(`<testcase name="t" classname="C"><failure><![CDATA[expected: <1> but was: <2> & more]]></failure></testcase>`);
    expect(c!.message).toBe("expected: <1> but was: <2> & more");
  });

  test("does not mistake <failures> or <errors> elements for a failure", () => {
    const [c] = parseJUnitXml(`<testcase name="t"><failures-note/><errors count="0"></errors></testcase>`);
    expect(c!.status).toBe("passed");
  });
});
