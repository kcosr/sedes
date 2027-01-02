import type { DriverInteraction, InteractionResponseInput } from "../../shared/protocol/backend.js";

// "token" in a technical discussion and "token=..." disclose different things.
// Match the context of a value, an environment lookup or a request for one.
const credential = String.raw`(?:pass(?:word|phrase|wd)|(?:api|access|private|secret|signing)[ _-]?key|authorization|credentials?|secret|token|cookie|session[ _-]?id)`;
const assigned = new RegExp(String.raw`${credential}["']?\s*[:=]`, "iu");
const argument = new RegExp(String.raw`--[\w-]{0,64}${credential}\s+\S`, "iu");
const lookup = new RegExp(
  String.raw`(?:\$(?:\{|env:)?|%|printenv\s+|(?:getenv|env|environ(?:\.get)?)[.([]\s*["']?)[\w-]{0,96}${credential}\b`,
  "iu",
);
const prompt = new RegExp(
  String.raw`(?:^\s*(?:(?:your|access|api|auth|session|bearer)\s+)?|\b(?:enter|paste|provide|supply|send|give|share|reveal|type|what(?:'s|\s+is))\b[^\n?]{0,64}\b)` +
    String.raw`${credential}(?:\s*(?:[?!:.]\s*)?$|\s+(?:for|to|here|please|below|and)\b)`,
  "iu",
);

/** An additional disclosure filter, never proof that arbitrary text is safe. */
export function safeDelegationText(text: string): boolean {
  return !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Bidi_Control}\ud800-\udfff]/u.test(text) &&
    !/(?:\bredacted\b|[<[(]\s*(?:[\w -]{0,32}\s)?(?:truncated|omitted|masked)\b|(?:…|\.{3})\s*(?:truncated|omitted)\b)/iu.test(text) &&
    !assigned.test(text) && !argument.test(text) && !lookup.test(text) && !prompt.test(text) &&
    !/(?:\bbearer\s+(?!(?:token|auth|authentication)(?:\s|[?.!,]|$))[\w.+/-]+|(?:-u|--user)\s+["']?[^\s:]+:\S)/iu.test(text) &&
    !/(?:\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[a-z0-9_-]{12,}|:\/\/[^\s/]+@|-----BEGIN [\w ]*PRIVATE KEY-----|\beyJ[\w-]+\.[\w-]+\.[\w-]+)/iu.test(text);
}

export function safeDelegationPath(path: string): boolean {
  return !!path.trim() && Buffer.byteLength(path) <= 4_096 && !/[\n\t]/u.test(path) && safeDelegationText(path) &&
    !/(?:^|[/\\])(?:\.ssh|\.aws|\.env|\.netrc|\.npmrc|\.git-credentials|credentials?|secrets?|tokens?|passwords?|private[_-]key)(?:[./\\_-]|$)|\.(?:pem|p12|pfx|key)$/iu.test(path);
}

function complete(text: { text: string; truncation?: unknown } | undefined): boolean {
  return !text || (!text.truncation && safeDelegationText(text.text));
}

export function canDelegateCommand(
  interaction: DriverInteraction,
  command: unknown,
  cwd: string | undefined,
): command is string {
  return interaction.kind === "decision" && !interaction.secret &&
    complete(interaction.title) && complete(interaction.message) && complete(interaction.code) &&
    typeof command === "string" && !!command.trim() &&
    Buffer.byteLength(command) <= 16_384 && safeDelegationText(command) &&
    (cwd === undefined || safeDelegationPath(cwd));
}

export function canDelegateQuestionnaire(interaction: DriverInteraction): boolean {
  return interaction.kind === "questionnaire" && !interaction.secret &&
    complete(interaction.message) && interaction.questions.every(question => {
      if (question.secret || !complete(question.header) || !complete(question.prompt) ||
          !question.prompt.text.trim()) return false;
      const input = question.input;
      if (input.kind === "text") return complete(input.placeholder);
      // Both providers encode answers by label, so duplicate labels lose identity.
      const choices = input.other ? [...input.options, input.other] : input.options;
      return new Set(choices.map(choice => choice.label.text)).size === choices.length &&
        choices.every(choice => !!choice.label.text.trim() && complete(choice.label) && complete(choice.description));
    });
}

/** Recheck against the adapter's current evidence immediately before native encoding. */
export function matchesDelegation(interaction: DriverInteraction, input: InteractionResponseInput): boolean {
  if (!("delegated" in input && input.delegated)) return true;
  const evidence = interaction.delegation;
  if (input.kind === "decision") {
    return evidence?.kind === "command" &&
      (input.selectedActionId === evidence.allowActionId || input.selectedActionId === evidence.denyActionId);
  }
  return input.kind === "questionnaire" && evidence?.kind === "questionnaire" &&
    interaction.kind === "questionnaire" && input.answers.length === interaction.questions.length &&
    interaction.questions.every((question, index) => {
      const submitted = input.answers[index];
      if (submitted?.questionId !== question.backendQuestionId) return false;
      const answer = submitted.answer;
      if (question.input.kind === "text") return answer.kind === "text" && !!answer.value.trim();
      if (answer.kind !== "single_choice") return false;
      if (question.input.other?.backendOptionId === answer.selectedOptionId) return !!answer.note?.trim();
      return question.input.options.some(option => option.backendOptionId === answer.selectedOptionId);
    });
}
