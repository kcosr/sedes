import { useId, type ReactNode } from "react";
import { AudioLines, Check, ChevronLeft, Cloud, Info, MessagesSquare, Moon, PhoneCall, Smile, Sparkles, Speech, TextQuote, Volume2 } from "lucide-react";
import {
  defaultRealtimeResponsesModel, realtimeDelegationSpeechSchema, realtimeReplyModeSchema,
  realtimeResponsesModelSchema, realtimeSpeechEagernessSchema,
} from "../../shared/protocol/application-preferences.js";
import type { ApplicationPreferenceControls } from "../components/settings/use-account-preferences.js";
import { Button } from "../components/ui/button.js";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger, type DialogLayer } from "../components/ui/dialog.js";
import { eyebrowClass } from "../components/ui/floating.js";
import { SegmentedControl, SegmentedControlItem } from "../components/ui/segmented-control.js";
import { cn } from "../lib/utils.js";
import {
  callStartupHelp, callStartupLabels, CallStartupOptions,
  callVoiceLabel, CallVoiceOptions, conversationalToneLabels, ConversationalToneOptions, intelligentDelegationHelp,
  delegationSpeechLabels, realtimeResponsesModelLabels, realtimeResponsesReasoningEffortLabels, realtimeSpeechEagernessLabels,
  ReasoningEffortSelect, RealtimePreferenceError, replyModeLabels, useRealtimePreferences,
} from "./RealtimePreferenceFields.js";
import { lockedClass, SwitchRow, VoiceSheetButton, VoiceSheetSelect } from "./VoiceSheetRows.js";

export function VoiceSheetHeading({ children, divider }: { children: ReactNode; divider?: boolean }) {
  return <h3 className={cn(eyebrowClass, "mx-3 text-muted-foreground", divider ? "border-t border-border pt-2" : "mt-2")}>{children}</h3>;
}

function Hint({ id, children }: { id?: string; children: ReactNode }) {
  return <p id={id} className="voice-sheet-help mx-3 flex gap-2 rounded-(--radius-ctl) bg-code p-2">
    <Info aria-hidden="true" className="mt-0.5 size-(--icon-sm) shrink-0" /><span>{children}</span>
  </p>;
}

function Choice({ name, label, description, isDefault, checked, locked, onSelect }: {
  name: string; label: string; description?: string; isDefault?: boolean; checked: boolean; locked: boolean; onSelect: () => void;
}) {
  const id = useId();
  return <label className={cn("relative flex min-h-12 items-center gap-3 rounded-(--menu-row-radius) px-3 py-2",
    "has-[:checked]:bg-code has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
    locked ? "cursor-not-allowed opacity-(--disabled-opacity)" : "cursor-pointer hover:bg-(--hover)")}>
    <input type="radio" className="absolute inset-0 size-full cursor-inherit opacity-0" name={name} checked={checked} data-autofocus={checked ? "" : undefined}
      aria-disabled={locked || undefined} aria-labelledby={id} aria-describedby={description ? `${id}-help` : isDefault ? `${id}-default` : undefined}
      onChange={() => { if (!locked) onSelect(); }} />
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="text-(length:--text-title) font-medium" id={id}>{label}</span>
      {description && <span className="voice-sheet-help" id={`${id}-help`}>{description}</span>}
    </span>
    {isDefault && <span className="voice-sheet-help" id={`${id}-default`}>Default</span>}
    {checked && <Check aria-hidden="true" className="size-(--icon-md) shrink-0" />}
  </label>;
}

function Submenu({ icon, label, choice, description, layer, children }: {
  icon: ReactNode; label: string; choice: string; description: string; layer: DialogLayer; children: ReactNode;
}) {
  return <Dialog>
    <DialogTrigger asChild><VoiceSheetButton icon={icon} label={label} choice={choice} /></DialogTrigger>
    <DialogContent layout="sheet" className="voice-sheet" layer={layer} showClose={false}>
      <DialogHeader>
        <DialogClose asChild><Button variant="ghost" className="-mt-2 -ml-2 min-h-11 self-start" aria-label="Back to Voice">
          <ChevronLeft aria-hidden="true" />Voice
        </Button></DialogClose>
        <div className="flex items-center gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-(--radius-ctl) bg-code [&>svg]:size-5">{icon}</span>
          <div className="grid gap-1">
            <DialogTitle>{label}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </div>
        </div>
      </DialogHeader>
      {children}
    </DialogContent>
  </Dialog>;
}

export function RealtimeQuickSettings({ controls, layer }: { controls: ApplicationPreferenceControls; layer: DialogLayer }) {
  const account = useRealtimePreferences(controls);
  const { preferences, saving, update } = account;
  const group = useId();
  const paceId = useId();
  const startupId = useId();
  const speechHintId = useId();
  if (!preferences) return account.error ? <RealtimePreferenceError account={account} />
    : <p className="voice-sheet-help mx-3" aria-live="polite">Loading call settings…</p>;

  const { realtimeSpeechEagerness: pace, realtimeCallStartup: startup, realtimeStandbyEnabled: standby, realtimeDelegationSpeech: speech,
    realtimeReplyMode: replies, realtimeResponsesModel: model, realtimeResponsesReasoningEffort: effort } = preferences;
  const effortLabel = effort === null ? "Model default" : effort === "none" ? "No reasoning"
    : `${realtimeResponsesReasoningEffortLabels[effort]} effort`;
  const speechHint = speech === "intelligent" ? intelligentDelegationHelp(model)
    : speech === "all_since_last_delegation" ? "Includes asides and questions GPT-Live already answered."
    : pace === "low" ? "Pauses over a second still start a new utterance, even on Low." : null;
  return <>
    <VoiceSheetHeading>All calls</VoiceSheetHeading>
    <div className="mx-3 mt-2 grid gap-1.5">
      <span className="flex items-center gap-2 text-(length:--text-title) font-medium">
        <AudioLines className="size-(--icon-md) text-muted-foreground" aria-hidden="true" />Speech eagerness
      </span>
      <SegmentedControl className="voice-sheet-modes h-12 w-full" value={pace} aria-label="Speech eagerness" aria-describedby={paceId}
        onValueChange={value => void update({ realtimeSpeechEagerness: realtimeSpeechEagernessSchema.parse(value) })}>
        {realtimeSpeechEagernessSchema.options.map(value => <SegmentedControlItem key={value} value={value}
          aria-disabled={saving || undefined} className={lockedClass}>{realtimeSpeechEagernessLabels[value]}</SegmentedControlItem>)}
      </SegmentedControl>
      <p className="voice-sheet-help" id={paceId}>{pace === "low" ? "More time to finish speaking."
        : pace === "high" ? "GPT-Live replies sooner during pauses." : "Low waits longer. High replies sooner."}</p>
    </div>
    <VoiceSheetSelect icon={<Volume2 aria-hidden="true" />} label="Call voice" value={preferences.realtimeCallVoice}
      choice={callVoiceLabel(preferences.realtimeCallVoice)} pending={saving} onChange={account.selectCallVoice}>
      <CallVoiceOptions />
    </VoiceSheetSelect>
    <VoiceSheetSelect icon={<Smile aria-hidden="true" />} label="Conversational tone" value={preferences.realtimeConversationalTone}
      choice={conversationalToneLabels[preferences.realtimeConversationalTone]} pending={saving} onChange={account.selectConversationalTone}>
      <ConversationalToneOptions />
    </VoiceSheetSelect>
    <VoiceSheetSelect icon={<PhoneCall aria-hidden="true" />} label="Call startup" value={startup}
      choice={callStartupLabels[startup]} pending={saving} describedBy={startupId} onChange={account.selectCallStartup}>
      <CallStartupOptions />
    </VoiceSheetSelect>
    <Hint id={startupId}>{callStartupHelp(startup)}</Hint>
    {startup === "speech" && <SwitchRow icon={<Moon aria-hidden="true" />} label="Standby" checked={standby} locked={saving} wrap
      description={standby ? `Pause after ${preferences.realtimeStandbySeconds} seconds of quiet` : "Stay active during pauses"}
      onCheckedChange={realtimeStandbyEnabled => void update({ realtimeStandbyEnabled })} />}

    <VoiceSheetHeading divider>GPT calls &amp; Intelligent delegation</VoiceSheetHeading>
    <Submenu layer={layer} icon={<Sparkles aria-hidden="true" />} label="Model & reasoning"
      choice={`${realtimeResponsesModelLabels[model]} · ${effortLabel}`} description="For new GPT calls and Intelligent delegation">
      <div role="radiogroup" aria-label="GPT call model" className="grid gap-1">
        <p className={cn(eyebrowClass, "text-muted-foreground")}>GPT call model</p>
        {realtimeResponsesModelSchema.options.map(value => <Choice key={value} name={group}
          label={realtimeResponsesModelLabels[value]} checked={model === value} locked={saving}
          isDefault={value === defaultRealtimeResponsesModel}
          onSelect={() => account.selectModel(value)} />)}
      </div>
      <label className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-(length:--text-title) font-medium">
        Reasoning effort<span><ReasoningEffortSelect account={account} quick /></span>
      </label>
      <p className="voice-sheet-help">Controls the work GPT-Live delegates to the selected model.</p>
      <RealtimePreferenceError account={account} />
    </Submenu>

    <VoiceSheetHeading divider>Default thread calls</VoiceSheetHeading>
    <VoiceSheetSelect icon={<TextQuote aria-hidden="true" />} label="Speech sent to thread" value={speech}
      choice={delegationSpeechLabels[speech]} pending={saving} describedBy={speechHint ? speechHintId : undefined}
      onChange={value => void update({ realtimeDelegationSpeech: realtimeDelegationSpeechSchema.parse(value) })}>
      {realtimeDelegationSpeechSchema.options.map(value => <option key={value} value={value}>{delegationSpeechLabels[value]}</option>)}
    </VoiceSheetSelect>
    {speechHint && <Hint id={speechHintId}>{speechHint}</Hint>}
    <SwitchRow icon={<MessagesSquare aria-hidden="true" />} label="Answer casual questions in the call"
      checked={preferences.realtimeAnswerCasualQuestions} locked={saving}
      onCheckedChange={realtimeAnswerCasualQuestions => void update({ realtimeAnswerCasualQuestions })} />
    <Submenu layer={layer} icon={<Speech aria-hidden="true" />} label="Spoken replies"
      choice={replyModeLabels[replies]} description="For new default thread calls">
      <div className="-mx-3 grid gap-2">
        <div role="radiogroup" aria-label="Spoken replies" className="mx-3 grid gap-1">
          {realtimeReplyModeSchema.options.map(value => <Choice key={value} name={`${group}-replies`} label={replyModeLabels[value]}
            checked={replies === value} locked={saving} onSelect={() => void update({ realtimeReplyMode: value })}
            description={value === "automatic" ? "Read the final answer when the turn finishes. This is the default."
              : "The agent chooses when to speak and can answer several requests together."} />)}
        </div>
        {replies === "agent_tool" ? <>
          <SwitchRow icon={<AudioLines aria-hidden="true" />} label="Acknowledge handoffs" wrap
            description="Let GPT-Live confirm it’s passing your request to the thread."
            checked={preferences.realtimeHandoffAcknowledgment} locked={saving}
            onCheckedChange={realtimeHandoffAcknowledgment => void update({ realtimeHandoffAcknowledgment })} />
          <Hint>Enable <strong>List pending voice requests</strong> and <strong>Submit voice result</strong> in the default thread’s Agent tools.</Hint>
        </> : <Hint>Select Agent tool replies to control handoff acknowledgments.</Hint>}
      </div>
      <RealtimePreferenceError account={account} />
    </Submenu>
    <p className="voice-sheet-help mx-3 flex items-start gap-2 border-y border-border py-2.5">
      <Cloud aria-hidden="true" className="mt-0.5 size-(--icon-sm) shrink-0" />For new calls on all your devices on this server.
    </p>
    <RealtimePreferenceError account={account} />
  </>;
}
