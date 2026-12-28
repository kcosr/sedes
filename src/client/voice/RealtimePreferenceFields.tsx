import {
  realtimeCallStartupSchema, type RealtimeCallStartup,
  defaultRealtimeCallVoice, realtimeCallVoiceGroups, realtimeCallVoiceSchema, type RealtimeCallVoice,
  defaultRealtimeConversationalTone, realtimeConversationalToneSchema, type RealtimeConversationalTone,
  realtimeResponsesReasoningEfforts, type RealtimeResponsesModel, type RealtimeResponsesReasoningEffort,
  type RealtimeSpeechEagerness, type RealtimeDelegationSpeech, type RealtimeReplyMode,
} from "../../shared/protocol/application-preferences.js";
import { isAndroidClient } from "../app/client-platform.js";
import { useAccountPreferences, type ApplicationPreferenceControls } from "../components/settings/use-account-preferences.js";
import { Button } from "../components/ui/button.js";
import { Callout } from "../components/ui/callout.js";
import { pendingPickerProps } from "./VoiceSheetRows.js";
import { NativeSelect } from "../components/ui/native-select.js";

export const realtimeResponsesModelLabels = {
  "gpt-6-luna": "GPT-6 Luna",
  "gpt-6-sol": "GPT-6 Sol",
  "gpt-6.1-terra": "GPT-6.1 Terra",
  "gpt-6.2-sol": "GPT-6.2 Sol",
} satisfies Record<RealtimeResponsesModel, string>;
export const realtimeResponsesReasoningEffortLabels = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
} satisfies Record<RealtimeResponsesReasoningEffort, string>;
export const realtimeSpeechEagernessLabels = {
  low: "Low",
  medium: "Medium",
  high: "High",
} satisfies Record<RealtimeSpeechEagerness, string>;

export const callStartupLabels = {
  quiet: "Start quietly",
  greet: "Greet me",
  speech: "Wait for my voice",
} satisfies Record<RealtimeCallStartup, string>;

export function CallStartupOptions() {
  return realtimeCallStartupSchema.options.map(value => <option key={value} value={value}>{callStartupLabels[value]}</option>);
}

export function callStartupHelp(startup: RealtimeCallStartup) {
  if (startup === "speech") return isAndroidClient()
    ? "GPT-Live waits until you speak. You can share your camera right away."
    : "GPT-Live waits until you speak.";
  const start = startup === "quiet" ? "New calls start immediately without a greeting."
    : "Sedes starts new calls immediately and asks GPT-Live to greet you briefly.";
  return `${start} Choose Wait for my voice to use Standby.`;
}

export function callVoiceLabel(voice: RealtimeCallVoice) {
  if (voice === "compas") return "Compás";
  if (voice === "luciernaga") return "Luciérnaga";
  return voice.charAt(0).toUpperCase() + voice.slice(1);
}

export function CallVoiceOptions() {
  return realtimeCallVoiceGroups.map(({ label, voices }) => (
    <optgroup key={label} label={label}>
      {voices.map(voice => <option key={voice} value={voice}>
        {callVoiceLabel(voice)}{voice === defaultRealtimeCallVoice ? " (default)" : ""}
      </option>)}
    </optgroup>
  ));
}

export const conversationalToneLabels = {
  direct: "Direct",
  warm: "Warm",
  upbeat: "Upbeat",
} satisfies Record<RealtimeConversationalTone, string>;

export function ConversationalToneOptions() {
  return realtimeConversationalToneSchema.options.map(tone => (
    <option key={tone} value={tone}>
      {conversationalToneLabels[tone]}{tone === defaultRealtimeConversationalTone ? " (default)" : ""}
    </option>
  ));
}

export const delegationSpeechLabels = {
  latest_utterance: "Latest utterance",
  all_since_last_delegation: "All speech since last delegation",
  intelligent: "Intelligent delegation",
} satisfies Record<RealtimeDelegationSpeech, string>;

export function intelligentDelegationHelp(model: RealtimeResponsesModel): string {
  return `On new default thread calls, ${realtimeResponsesModelLabels[model]} turns your conversation and any shared camera context into a text request. OpenAI charges extra for this step.`;
}

export const replyModeLabels = {
  automatic: "Automatic replies",
  agent_tool: "Agent tool replies",
} satisfies Record<RealtimeReplyMode, string>;

export function useRealtimePreferences(controls: ApplicationPreferenceControls) {
  const account = useAccountPreferences(controls);
  const selectModel = (model: RealtimeResponsesModel) => {
    const selected = account.preferences?.realtimeResponsesReasoningEffort ?? null;
    const effort = selected !== null && realtimeResponsesReasoningEfforts(model).includes(selected) ? selected : null;
    void account.update({ realtimeResponsesModel: model, realtimeResponsesReasoningEffort: effort });
  };
  const selectCallVoice = (value: string) => {
    void account.update({ realtimeCallVoice: realtimeCallVoiceSchema.parse(value) });
  };
  const selectCallStartup = (value: string) => {
    void account.update({ realtimeCallStartup: realtimeCallStartupSchema.parse(value) });
  };
  const selectConversationalTone = (value: string) => {
    void account.update({ realtimeConversationalTone: realtimeConversationalToneSchema.parse(value) });
  };
  return { ...account, selectModel, selectCallVoice, selectCallStartup, selectConversationalTone };
}

type RealtimeAccount = ReturnType<typeof useRealtimePreferences>;

export function ReasoningEffortSelect({ account, quick = false }: { account: RealtimeAccount; quick?: boolean }) {
  const selectedModel = account.preferences?.realtimeResponsesModel;
  const selectedEffort = account.preferences?.realtimeResponsesReasoningEffort;
  const availableEfforts = selectedModel ? realtimeResponsesReasoningEfforts(selectedModel) : [];
  return <NativeSelect value={account.preferences ? selectedEffort ?? "default" : ""}
    {...pendingPickerProps(quick && account.saving)}
    disabled={!account.preferences || (!quick && account.saving)} onChange={event => {
      if (account.saving) return;
      const effort = event.currentTarget.value;
      void account.update({ realtimeResponsesReasoningEffort: effort === "default" ? null : effort as RealtimeResponsesReasoningEffort });
    }}>
    {!account.preferences ? <option value="" disabled>{account.error ? "Unavailable" : "Loading…"}</option> : null}
    <option value="default">Model default</option>
    {availableEfforts.map(effort => (
      <option key={effort} value={effort}>{realtimeResponsesReasoningEffortLabels[effort]}</option>
    ))}
  </NativeSelect>;
}

export function RealtimePreferenceError({ account }: { account: RealtimeAccount }) {
  return account.error ? <Callout tone="danger" role="alert"
    action={<Button variant="outline" size="sm" onClick={event => {
      // Retry disappears when the read starts. Restore focus inside the current sheet.
      event.currentTarget.closest(".voice-sheet")?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
      void account.load();
    }}>Retry</Button>}>
    {account.error}
  </Callout> : null;
}
