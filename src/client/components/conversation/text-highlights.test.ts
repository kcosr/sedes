import type { Element, ElementContent } from "hast";
import { describe, expect, it } from "vitest";
import type { TextHighlightRule } from "../../../shared/protocol/text-highlights.js";
import { compileTextHighlights, rehypeTextHighlights } from "./text-highlights.js";

function rule(color: TextHighlightRule["color"], ...terms: string[]): TextHighlightRule {
  return { color, terms, enabled: true, bold: false };
}

function matches(text: string, ...rules: TextHighlightRule[]) {
  const matcher = compileTextHighlights({ enabled: true, rules })!;
  const paragraph: Element = {
    type: "element", tagName: "p", properties: {}, children: [{ type: "text", value: text }],
  };
  rehypeTextHighlights(matcher)()({ type: "root", children: [paragraph] });
  const content = (node: ElementContent): string =>
    node.type === "element" ? node.children.map(content).join("") : node.value;
  expect(content(paragraph)).toBe(text);
  return paragraph.children.flatMap(node =>
    node.type === "element" ? [[node.properties["data-text-highlight"], content(node)]] : []);
}

describe("reply text highlights", () => {
  it("omits the transform when no rule can apply", () => {
    const blue = rule("blue", "ready");
    expect(compileTextHighlights({ enabled: false, rules: [blue] })).toBeUndefined();
    expect(compileTextHighlights({ enabled: true, rules: [{ ...blue, enabled: false }] })).toBeUndefined();
    expect(compileTextHighlights({ enabled: true, rules: [] })).toBeUndefined();
  });

  it("resolves overlaps by rule, then leftmost and longest actual match", () => {
    expect(matches("On staging now. PAY-123. Book review. Build ready.",
      { ...rule("cyan", "PAY-*"), enabled: false },
      rule("green", "staging", "PAY-1*", "PAY-123", "review", "book", "book review", "build ready", "build"),
      rule("blue", "on staging", "staging now", "book", "ready"),
      rule("amber", "On", "now"))).toEqual([
      ["amber", "On"], ["green", "staging"], ["amber", "now"],
      ["green", "PAY-123"], ["green", "Book review"], ["green", "Build ready"],
    ]);
    expect(matches("PAY-123.4 ready", rule("green", "PAY-123", "PAY-*"), rule("blue", "4 ready")))
      .toEqual([["green", "PAY-123.4"]]);
    expect(matches("one two two two", rule("blue", "one two"), rule("green", "two two")))
      .toEqual([["blue", "one two"], ["green", "two two"]]);
  });

  it("uses Unicode word boundaries, literal punctuation and original whitespace", () => {
    expect(matches("मित्र cafe\u0301 cafe", rule("blue", "म*", "cafe")))
      .toEqual([["blue", "मित्र"], ["blue", "cafe"]]);
    expect(matches("⚠️blocked 1️⃣PAY-12", rule("green", "blocked", "PAY-*")))
      .toEqual([["green", "blocked"], ["green", "PAY-12"]]);
    expect(matches("İ😀  Code \n  REVIEW 🐾  c++ a.b Axb [x] abc123 λabc _abc abc-4 café CAFÉ κάφε.",
      rule("blue", "code review", "C++", "a.b", "[x]", "abc", "café", "ΚΆΦΕ"))).toEqual([
      ["blue", "Code \n  REVIEW"], ["blue", "c++"], ["blue", "a.b"], ["blue", "[x]"],
      ["blue", "abc"], ["blue", "café"], ["blue", "CAFÉ"], ["blue", "κάφε"],
    ]);
  });

  it("bounds wildcards to one token and leaves trailing punctuation outside", () => {
    const long = "a".repeat(64);
    expect(matches(`...gpt-5.6-codex, PAY-43.a. claude-default! Pi foo42bar foobar foo bar a${long}Z a${long}2Z`,
      rule("violet", "gpt-*-codex", "PAY-*", "*default", "*pi", "foo*bar", "a*Z"))).toEqual([
      ["violet", "gpt-5.6-codex"], ["violet", "PAY-43.a"], ["violet", "claude-default"],
      ["violet", "Pi"], ["violet", "foo42bar"], ["violet", "foobar"], ["violet", `a${long}Z`],
    ]);
    expect(matches("Reviewers. Next and review .next and reviewers next and review up-next",
      rule("green", "review* next", "review *next")))
      .toEqual([["green", "reviewers next"], ["green", "review up-next"]]);
  });

  it("bounds extra DOM and avoids treating a clipped word as a match", () => {
    expect(matches("x ".repeat(1_000), rule("cyan", "x"))).toHaveLength(500);
    expect(matches("go " + " ".repeat(65_530) + "going", rule("green", "go", "goi", "going")))
      .toEqual([["green", "go"]]);
  });
});
