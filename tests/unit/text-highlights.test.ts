import { describe, expect, it } from "vitest";
import {
  textHighlightSettingsSchema,
  updateTextHighlightsRequestSchema,
} from "../../src/shared/protocol/text-highlights.js";

const rule = { enabled: true, color: "blue", bold: true, terms: ["tests passed", "PAY-*", "gpt-*-codex"] };
const change = { enabled: true, rules: [rule], expectedRevision: 0 };

describe("text highlight settings", () => {
  it("preserves priority, normalizes surrounding spaces and separates writes from reads", () => {
    const disabled = { ...rule, enabled: false, terms: ["  changes requested  "] };
    const input = { ...change, rules: [disabled, rule] };
    const { expectedRevision, ...fields } = updateTextHighlightsRequestSchema.parse(input);
    expect(fields.rules).toEqual([{ ...disabled, terms: ["changes requested"] }, rule]);
    expect(textHighlightSettingsSchema.safeParse(input).success).toBe(false);
    const settings = { ...fields, revision: expectedRevision + 1 };
    expect(textHighlightSettingsSchema.parse(settings)).toEqual(settings);
    expect(updateTextHighlightsRequestSchema.safeParse(settings).success).toBe(false);
  });

  it("bounds both the number of rules and the total terms, including disabled rules", () => {
    const rules = Array.from({ length: 20 }, () => ({
      ...rule, enabled: false, terms: ["a", "b", "c", "d", "e".repeat(64)],
    }));
    const valid = () => updateTextHighlightsRequestSchema.safeParse({ ...change, rules }).success;
    expect(valid()).toBe(true);
    rules[0]!.terms.push("over budget");
    expect(valid()).toBe(false);
    expect(updateTextHighlightsRequestSchema.safeParse({ ...change, rules: Array(21).fill(rule) }).success).toBe(false);
  });

  it.each(["", "   ", "*", "a**b", "*a*", "a,b", "a\nb", "a".repeat(65)])("rejects invalid term %j", term => {
    expect(updateTextHighlightsRequestSchema.safeParse({
      ...change, rules: [{ ...rule, terms: [term] }],
    }).success).toBe(false);
  });
});
