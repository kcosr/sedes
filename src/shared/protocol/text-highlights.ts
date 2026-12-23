import { z } from "zod";

export const MAX_TEXT_HIGHLIGHT_RULES = 20;
export const MAX_TEXT_HIGHLIGHT_TERMS = 100;
export const MAX_TEXT_HIGHLIGHT_TERM_LENGTH = 64;
const tooManyTerms = `Use at most ${MAX_TEXT_HIGHLIGHT_TERMS} words or phrases across all rules.`;

export const textHighlightColors = ["blue", "green", "amber", "violet", "rose", "cyan"] as const;
export type TextHighlightColor = (typeof textHighlightColors)[number];

// Only the single wildcard is special. Keep the comma-separated editor lossless.
const termSchema = z.string().trim()
  .min(1, "Enter a word or phrase.")
  .max(MAX_TEXT_HIGHLIGHT_TERM_LENGTH, `Use at most ${MAX_TEXT_HIGHLIGHT_TERM_LENGTH} characters per word or phrase.`)
  .refine(term => !/[,\p{Cc}]/u.test(term), "Separate words or phrases with commas.")
  .refine(term => term !== "*" && term.indexOf("*") === term.lastIndexOf("*"),
    "Use at most one * per term, with some text before or after it.");

const ruleSchema = z.strictObject({
  enabled: z.boolean(),
  color: z.enum(textHighlightColors),
  bold: z.boolean(),
  terms: z.array(termSchema).min(1, "Enter a word or phrase.").max(MAX_TEXT_HIGHLIGHT_TERMS, tooManyTerms),
});
export type TextHighlightRule = z.infer<typeof ruleSchema>;

const fields = {
  enabled: z.boolean(),
  rules: z.array(ruleSchema).max(MAX_TEXT_HIGHLIGHT_RULES).refine(
    rules => rules.reduce((total, rule) => total + rule.terms.length, 0) <= MAX_TEXT_HIGHLIGHT_TERMS,
    tooManyTerms,
  ),
};
const revision = z.number().int().nonnegative();

export const textHighlightSettingsSchema = z.strictObject({ ...fields, revision });
export type TextHighlightSettings = z.infer<typeof textHighlightSettingsSchema>;

export const updateTextHighlightsRequestSchema = z.strictObject({ ...fields, expectedRevision: revision });
export type UpdateTextHighlightsRequest = z.infer<typeof updateTextHighlightsRequestSchema>;
