import type { Element, ElementContent, Root } from "hast";
import { createContext } from "react";
import type {
  TextHighlightColor,
  TextHighlightSettings,
} from "../../../shared/protocol/text-highlights.js";

// Bound both matching work and added DOM per reply, including unusually dense Markdown.
const MAX_TEXT_UNITS = 65_536;
const MAX_TEXT_NODES = 4_096;
const MAX_INLINE_CODE_UNITS = 256;
const MAX_CANDIDATES = 4_096;
const MAX_SPANS = 500;

type CompiledTerm = {
  readonly literal: RegExp;
  readonly before?: RegExp;
  readonly after?: RegExp;
};

export type TextHighlightMatcher = readonly {
  readonly color: TextHighlightColor;
  readonly bold: boolean;
  readonly terms: readonly CompiledTerm[];
}[];

export const TextHighlightContext = createContext<TextHighlightMatcher | undefined>(undefined);

// Combining marks belong to their word, except emoji presentation and keycap marks.
const word = String.raw`(?:[\p{L}\p{N}_]|(?![\uFE00-\uFE0F\u20E3])\p{M})`;
const token = `(?:${word}|[.-])`;
const leftBoundary = `(?<!${word})`;
const rightBoundary = `(?!${word})`;

function literalPattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/\s+/gu, " ");
}

function compileTerm(term: string): CompiledTerm {
  const [left = "", right] = term.split("*").map(literalPattern);
  if (right === undefined) return { literal: new RegExp(leftBoundary + left + rightBoundary, "giu") };

  // Scan for a required literal first. Only at those hits can a wildcard
  // inspect up to 64 adjacent characters. Keep sentence punctuation outside.
  const startGuard = !left || left.endsWith(" ") ? "(?![.-])" : "";
  const endGuard = !right || right.startsWith(" ") ? "(?<![.-])" : "";
  const wildcard = `(?:${startGuard}${token}{1,64}${endGuard})?`;
  if (!left) {
    return {
      literal: new RegExp(right + rightBoundary, "giu"),
      before: new RegExp(`(?<=(${leftBoundary}${wildcard}))`, "iuy"),
    };
  }
  return {
    literal: new RegExp(leftBoundary + left, "giu"),
    after: new RegExp(wildcard + right + rightBoundary, "iuy"),
  };
}

export function compileTextHighlights(
  settings: Pick<TextHighlightSettings, "enabled" | "rules">,
): TextHighlightMatcher | undefined {
  if (!settings.enabled) return undefined;
  const matcher = settings.rules.filter(rule => rule.enabled).map(rule => ({
    color: rule.color,
    bold: rule.bold,
    terms: rule.terms.map(compileTerm),
  }));
  return matcher.length ? matcher : undefined;
}

interface Range {
  start: number;
  end: number;
  color: TextHighlightColor;
  bold: boolean;
}

interface Budget {
  units: number;
  nodes: number;
  candidates: number;
  spans: number;
}

function ranges(text: string, matcher: TextHighlightMatcher, budget: Budget): Range[] {
  // Collapse whitespace just once. Even a very long run after a wildcard
  // then costs a single comparison per candidate, without backtracking.
  const source = text.slice(0, budget.units);
  const input = source.replace(/\s+/gu, " ");
  budget.units -= source.length;
  budget.nodes--;
  let claimed: Uint8Array | undefined;
  const hits: Range[] = [];
  for (const { color, bold, terms } of matcher) {
    const candidates: Range[] = [];
    for (const { literal, before, after } of terms) {
      literal.lastIndex = 0;
      let match: RegExpExecArray | null;
      while (budget.candidates && (match = literal.exec(input))) {
        budget.candidates--;
        // This candidate may lose to an earlier rule. Keep overlapping
        // starts available, advancing by one complete Unicode code point.
        literal.lastIndex = match.index + (input.codePointAt(match.index)! > 0xffff ? 2 : 1);
        let from = match.index;
        let to = from + match[0].length;
        if (before) {
          before.lastIndex = from;
          const prefix = before.exec(input);
          if (!prefix) continue;
          from -= prefix[1]!.length;
        } else if (after) {
          after.lastIndex = to;
          if (!after.test(input)) continue;
          to = after.lastIndex;
        }
        // The scan limit is not evidence of a word boundary.
        if (to === input.length && source.length < text.length) continue;
        candidates.push({ start: from, end: to, color, bold });
      }
    }
    // Earlier rules claim ranges first. Within each rule, prefer the
    // leftmost match, then the longest actual match at that position.
    candidates.sort((a, b) => a.start - b.start || b.end - a.end);
    for (const candidate of candidates) {
      const { start, end } = candidate;
      claimed ??= new Uint8Array(input.length);
      if (claimed.subarray(start, end).includes(1)) continue;
      claimed.fill(1, start, end);
      hits.push(candidate);
    }
    if (!budget.candidates) break;
  }
  const selected = hits.sort((a, b) => a.start - b.start).slice(0, budget.spans);
  if (selected.length && source.length !== input.length) {
    // Reconstruct only when needed, in UTF-16 units like match.index and
    // String.slice. A whitespace run represents one normalized space.
    const offsets = Array.from(source.matchAll(/\s+|\S/g), match => match.index);
    offsets.push(source.length);
    for (const hit of selected) {
      hit.start = offsets[hit.start]!;
      hit.end = offsets[hit.end]!;
    }
  }
  return selected;
}

/** Decorate text leaves only, after question boundaries and their note labels are resolved. */
export function rehypeTextHighlights(matcher: TextHighlightMatcher): () => (tree: Root) => void {
  return () => tree => {
    const budget: Budget = { units: MAX_TEXT_UNITS, nodes: MAX_TEXT_NODES, candidates: MAX_CANDIDATES, spans: MAX_SPANS };
    const exhausted = () => !budget.units || !budget.nodes || !budget.candidates || !budget.spans;
    function visit(node: Element): void {
      if (node.tagName === "pre" || node.tagName === "button" || node.tagName === "sup") return;
      if (node.tagName === "code" && node.children.some(child =>
        child.type !== "text" || child.value.length > MAX_INLINE_CODE_UNITS)) return;

      node.children = node.children.flatMap((child): ElementContent | ElementContent[] => {
        if (exhausted()) return child;
        if (child.type === "element") visit(child);
        if (child.type !== "text" || child.value === "\n") return child;
        const text = child.value;
        const matches = ranges(text, matcher, budget);
        if (!matches.length) return child;
        const result: ElementContent[] = [];
        let previous = 0;
        for (const { start, end, color, bold } of matches) {
          if (previous < start) result.push({ type: "text", value: text.slice(previous, start) });
          result.push({
            type: "element",
            tagName: "span",
            properties: { "data-text-highlight": color, ...(bold && { "data-text-highlight-bold": "true" }) },
            children: [{ type: "text", value: text.slice(start, end) }],
          });
          previous = end;
        }
        if (previous < text.length) result.push({ type: "text", value: text.slice(previous) });
        budget.spans -= matches.length;
        return result;
      });
    }
    for (const child of tree.children) {
      if (exhausted()) break;
      if (child.type === "element") visit(child);
    }
  };
}
