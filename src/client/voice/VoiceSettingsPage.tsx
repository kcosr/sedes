import { ResetThreadPlayback } from "./ResetThreadPlayback.js";
import { useEffect, useId, useRef, useState } from "react";
import {
  realtimeInactivityMinutes, realtimeResponsesModelSchema, realtimeDelegationSpeechSchema, realtimeReplyModeSchema,
  realtimeSpeechEagernessSchema, realtimeStandbySeconds,
} from "../../shared/protocol/application-preferences.js";
import type { ApplicationClientStore } from "../stores/ApplicationClientStore.js";
import { useApplicationStore } from "../stores/ApplicationClientStore.js";
import { SettingsPage } from "../components/settings/SettingsPage.js";
import { SettingsSection } from "../components/settings/SettingsSection.js";
import { SettingsField, SwitchField } from "../components/settings/SettingsField.js";
import {
  callStartupHelp, CallStartupOptions,
  CallVoiceOptions, ConversationalToneOptions, delegationSpeechLabels, intelligentDelegationHelp, realtimeResponsesModelLabels, realtimeSpeechEagernessLabels, replyModeLabels,
  ReasoningEffortSelect, RealtimePreferenceError, useRealtimePreferences,
} from "./RealtimePreferenceFields.js";
import type { ApplicationPreferenceControls } from "../components/settings/use-account-preferences.js";
import { Button } from "../components/ui/button.js";
import { Callout } from "../components/ui/callout.js";
import { useFieldControl } from "../components/ui/control.js";
import { Input } from "../components/ui/input.js";
import { NativeSelect } from "../components/ui/native-select.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/ui/select.js";
import { SearchableSelect } from "../components/ui/searchable-select.js";
import { useTouchDensity } from "../app/use-touch-density.js";
import { isAndroidClient, isElectronClient } from "../app/client-platform.js";
import { useVoiceState } from "./VoiceProvider.js";
import { recentVoiceErrors, type NativeVoiceStore } from "./NativeVoiceStore.js";
import { nativeThreadTitle, type NativeEarlyReplyPlaybackMode, type NativeVoiceSettings, type NativeVoiceState } from "./native-voice-plugin.js";
import { hasRecordingWork, VoiceMicrophone } from "./VoiceMicrophone.js";
import { pendingPickerProps } from "./VoiceSheetRows.js";
import { ThreadPicker } from "../components/ThreadPicker.js";
import { defaultThreadChoices, useDefaultThread } from "../app/default-thread.js";
import { useHideFloatingBarInSedes, useShowCallCost, useTapFloatingIconToRecord, useVoiceBarVisibility, type VoiceBarVisibility } from "./voice-bar-preference.js";
import { FloatingVoiceButton } from "./FloatingVoiceButton.js";
import { canEnableVoice, firstUpdateOverride, isSpeechMode, resumeVoice, voiceReadiness, voiceThreadFilterWarning } from "./voice-session.js";
import { savedRecording, VoiceRecordingRecovery } from "./VoiceRecordingRecovery.js";
import { VoiceSpeechContent } from "./VoiceSpeechContent.js";
import { useRealtimeVideoSettings, useRealtimeVoiceView } from "./RealtimeVoiceControls.js";

const earlyReplyOptions = [
  ["off", "Off", "Wait for the progress update or turn to finish."],
  ["responsive", "Responsive", "Read ready sentences once they total 6 words."],
  ["balanced", "Balanced", "Read ready sentences once they total 15 words."],
  ["natural", "Natural", "Group at least 15 words at paragraph breaks. Allow sentence breaks once a paragraph reaches 60 words."],
] as const;
const toggles = [
  ["pinDefaultVoiceThread", "Pin default thread", "Use this as the initial recording target while viewing other threads."],
  ["autoListen", "Auto-listen", "Open the mic for one follow-up after an eligible notification. Hands-free reopens it after each successful send, even with Auto-listen off."],
  ["interruptByVoice", "Interrupt by voice", "In Speak, talk over replies only when you see “Speaking · Listening”, even when locked. A pause sends unless Keep listening is on. Bluetooth speakers without a mic use the phone mic. Headsets may use call audio. Choose the built-in mic under Microphone input to keep Bluetooth media audio."],
  ["waitForFirstUpdate", "Wait for first update", "In Hands-free, wait up to 8 seconds for a new turn’s first spoken update to start. Listening resumes after playback. Requires Speak, Messages and spoken turn progress."],
  ["keepListeningByDefault", "Keep listening by default", "Record through pauses as one message. Applies to new manual and automatic recordings. Use ∞ to change just the current recording."],
  ["ignoreOtherDevices", "Ignore voice started on other devices", "Automations are still included."],
  ["onlyVoiceThread", "Only play from default thread", "Limit automatic playback to the default thread above."],
  ["followComposerMode", "Follow composer's selected mode", "Use its Steer or Queue choice. Otherwise queue while a thread is running."],
  ["recognizeStopCommand", "Recognize stop command", "Say “stop” or “stop listening” and pause to cancel. With Keep listening on, use Cancel. Tapping Send submits those words."],
  ["announceRecordingThread", "Announce recording thread", "Read the destination before a new headset or notification recording. Skip in-app starts, playback interruptions to reply, and automatic follow-up recording."],
  ["recognitionCues", "Recognition cues", "Play tones for recording and recognition results."],
  ["headsetControls", "Headset controls", "Use headset buttons to control recording and speech or end an active Realtime call."],
] as const;
const numbers = [
  ["speechTextLimit", "Speech chunk limit", 2, 4096, "Characters per request; longer speech is split into chunks."],
  ["recognitionStartTimeoutMs", "Recognition start timeout (ms)", 1000, 300000, "Maximum wait for speech to begin."],
  ["recognitionCompletionTimeoutMs", "Recognition completion timeout (ms)", 1000, 300000, "Maximum recording time after speech begins."],
  ["recognitionResultTimeoutMs", "Recognition result timeout (ms)", 1000, 300000, "Maximum wait for the final transcript after recording ends."],
  ["recognitionEndSilenceMs", "Recognition end silence (ms)", 100, 30000, "Silence before ending capture."],
  ["startupPreRollMs", "Startup pre-roll (ms)", 0, 5000, "Playback and cue warmup silence before recording."],
  ["cueGain", "Cue gain (%)", 0, 200, "Volume of recognition cues."],
  ["ttsGain", "Speech gain (%)", 0, 200, "Volume of spoken notifications and replies outside Realtime."],
  ["realtimeGain", "Realtime gain (%)", 0, 200, "Call volume changes on save. 0% silences replies and keeps the call connected with your mic unchanged. Speech may distort above 100%."],
] as const;
export function VoiceSettingsPage({ store, applicationStore, applicationPreferences }: {
  store: NativeVoiceStore;
  applicationStore: ApplicationClientStore;
  applicationPreferences?: ApplicationPreferenceControls;
}): React.JSX.Element {
  const desktop = isElectronClient();
  const state = useVoiceState(store);
  const application = useApplicationStore(applicationStore);
  const defaultThread = useDefaultThread();
  const threads = defaultThreadChoices(application.snapshot?.threads ?? [], defaultThread?.thread);
  const earlyReplyHelpId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const [picker, setPicker] = useState(false);
  const [barVisibility, setBarVisibility] = useVoiceBarVisibility();
  const [hideInApp, setHideInApp] = useHideFloatingBarInSedes();
  const [tapToRecord, setTapToRecord] = useTapFloatingIconToRecord();
  const [showCallCost, setShowCallCost] = useShowCallCost();
  const video = useRealtimeVideoSettings();
  const native = state.native;
  const realtime = useRealtimeVoiceView(native, threads);
  const resetOverrides = <ResetThreadPlayback store={applicationStore.threadPlayback} fallbackFocus={heading} />;
  if (!native || !native.identity) return <SettingsPage title="Voice" headingRef={heading}>
    {!native && state.loading ? <p role="status">Connecting voice to this server…</p> : <>
      <Callout tone="danger">{state.error ?? "Voice could not connect to this server."}</Callout>
      <Button disabled={state.pending} onClick={() => { void store.reconnect().catch(() => undefined); }}>Retry voice connection</Button>
    </>}
    {resetOverrides}
  </SettingsPage>;
  const settings = native.settings;
  const recordingWork = hasRecordingWork(native);
  const speechBlocked = !isSpeechMode(settings.audioMode) && !canEnableVoice(settings, native.speech.credentialConfigured);
  const setupHelp = !settings.speechEndpoint ? "Add a speech endpoint below." : !native.speech.credentialConfigured ? "Add a speech credential below." : "Choose speech models and a voice below.";
  const update = (patch: Partial<NativeVoiceSettings>) => { void store.update(patch).catch(() => undefined); };
  const errors = recentVoiceErrors(state);
  const voiceThreadLabel = settings.voiceThreadTitle ?? (settings.voiceThreadId
    ? threads.find(thread => thread.id === settings.voiceThreadId)?.title.text.trim() || "Untitled thread" : "Choose thread");
  const defaultThreadHelp = realtime ? "Receives requests from default thread calls."
    : "Shared with General settings and quick navigation. Used when pinned or when no thread is visible.";
  const defaultThreadField = <SettingsField label="Default thread" description={defaultThreadHelp}>
    <div className="flex flex-wrap gap-2"><VoiceThreadButton disabled={state.pending} onClick={() => setPicker(true)}>{voiceThreadLabel}</VoiceThreadButton>
      {settings.voiceThreadId ? <Button variant="ghost" disabled={state.pending} onClick={() => update({ voiceThreadId: null, voiceThreadTitle: null })}>Clear</Button> : null}</div>
  </SettingsField>;
  return <SettingsPage title="Voice" headingRef={heading} description="Playback defaults are saved on this device. Thread playback overrides are shared across your devices.">
    {errors.length ? <Callout tone="danger" role="alert" action={<Button variant="outline" size="sm" onClick={() => store.dismissErrors()}>Clear errors</Button>}>
      {errors.length === 1 ? errors[0] : <ul className="grid gap-1">{errors.map(error => <li key={error}>{error}</li>)}</ul>}
    </Callout> : null}
    <SettingsSection title="Voice session" card>
      <SettingsField label="Audio mode" description={realtime ? realtime.canStart ? "Use the waveform in the Voice bar for a GPT call, or the handset for your default thread." : undefined : speechBlocked ? setupHelp
        : "Input keeps replies silent and limits Auto-listen to the thread on screen. Speak reads selected notifications aloud."}>
        <NativeSelect value={settings.audioMode} disabled={state.pending} onChange={event => {
          const audioMode = event.target.value as NativeVoiceSettings["audioMode"];
          if (!isSpeechMode(audioMode) || !speechBlocked) update({ audioMode });
        }}>
          <option value="off">Off</option><option value="input" disabled={speechBlocked}>Input</option><option value="speak" disabled={speechBlocked}>Speak</option><option value="realtime">Realtime</option>
        </NativeSelect>
      </SettingsField>
      {settings.audioMode === "speak" ? <>
        <SwitchField label="Announce events" checked={settings.announceEvents} disabled={state.pending}
          onCheckedChange={announceEvents => update({ announceEvents })} />
        <VoiceSpeechContent value={settings.readAloud} pending={state.pending} onChange={readAloud => update({ readAloud })} />
      </> : null}
      {realtime ? <>
        {defaultThreadField}
        <SwitchField label="Show call cost" checked={showCallCost} onCheckedChange={setShowCallCost}
          description="Show estimated voice cost on this device’s Voice bar. Excludes model and tool charges." />
        {video && <SwitchField {...video.support} />}
        {video?.screenOff && <SwitchField {...video.screenOff} />}
        {applicationPreferences ? <RealtimeAccountSettings controls={applicationPreferences} /> : null}
      </> : resetOverrides}
      {settings.audioMode === "speak" && settings.readAloud === "messages" ? <SettingsField label="Early reply playback"
        description="Start reading while the agent writes. This applies to final answers and enabled progress updates that the agent identifies early.">
        <Select value={native.speech.earlyReplyPlayback} disabled={state.pending}
          onValueChange={value => { void store.setEarlyReplyPlayback(value as NativeEarlyReplyPlaybackMode).catch(() => undefined); }}>
          <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent className="w-[var(--radix-select-trigger-width)] max-w-[calc(100vw-16px)]">
            {earlyReplyOptions.map(([mode, label, help]) => <SelectItem key={mode} value={mode}
              aria-describedby={`${earlyReplyHelpId}-${mode}`} description={<span id={`${earlyReplyHelpId}-${mode}`}>{help}</span>}>
              {label}
            </SelectItem>)}
          </SelectContent>
        </Select>
      </SettingsField> : null}
      {isAndroidClient() ? <SettingsField label="In-app voice bar"
        description="Always keeps the bottom bar visible. Hide when floating hides it while the floating controls are visible. Floating voice sends speech alone and leaves your Chat draft intact. Recovery and required call controls stay available.">
        <NativeSelect value={barVisibility} onChange={event => setBarVisibility(event.currentTarget.value as VoiceBarVisibility)}>
          <option value="always">Always</option>
          <option value="enabled">When enabled</option>
          <option value="floating">Hide when floating</option>
          <option value="hidden">Hidden</option>
        </NativeSelect>
      </SettingsField> : <SwitchField label="Show voice bar when off" description="Keep a dimmed bar under the composer."
        checked={barVisibility === "always"} onCheckedChange={show => setBarVisibility(show ? "always" : "enabled")} />}
      <FloatingVoiceButton store={store} connectionGeneration={native.connectionGeneration} />
      {isAndroidClient() && <SwitchField label="Hide floating bar in Sedes"
        description="Hide the floating controls while Sedes is open. The icon returns to the same spot when you switch apps."
        checked={hideInApp} onCheckedChange={setHideInApp} />}
      {isAndroidClient() && <SwitchField label="Tap floating icon to record"
        description="When Input or Speak is idle, tapping the floating icon expands the bar and starts recording."
        checked={tapToRecord} onCheckedChange={setTapToRecord} />}
      {isSpeechMode(settings.audioMode) && native.actions.canResume ? <Button disabled={state.pending} onClick={() => { void resumeVoice(store).catch(() => undefined); }}>Resume voice</Button> : null}
      <p role="status">{realtime ? <>{realtime.status}{native.realtime.phase !== "idle" && realtime.title ? ` · ${realtime.title}` : ""}</>
        : native.ready ? voiceThreadFilterWarning(settings) ?? voiceReadiness(native.readiness) : voiceReadiness(native.readiness)}</p>
      {native.readiness === "storageUnavailable" ? <Button aria-disabled={state.pending || undefined} onClick={() => { if (!state.pending) void store.reconnect().catch(() => undefined); }}>Retry voice connection</Button>
        : !native.clientConnectionToken && <Button disabled={state.pending} onClick={() => { void store.reconnect().catch(() => undefined); }}>Retry client connection</Button>}
    </SettingsSection>
    {!desktop && savedRecording(native) ? <SettingsSection title="Saved dictation" card>
      <VoiceRecordingRecovery store={store} threads={threads} />
    </SettingsSection> : null}
    <SpeechProviderSettings store={store} native={native} pending={state.pending} recordingWork={recordingWork} />
    <SettingsSection title="Speech text" card>
      <SwitchField label="Clean up formatting for speech" checked={settings.cleanSpeechText} disabled={state.pending}
        description="Read Markdown as text, including link labels and code contents. Applies to queued and future speech."
        onCheckedChange={cleanSpeechText => update({ cleanSpeechText })} />
    </SettingsSection>
    <SettingsSection title="Targets and behavior" card>
      {!realtime ? defaultThreadField : null}
      {toggles.filter(([key]) => !desktop || (key !== "interruptByVoice" && key !== "headsetControls" && key !== "announceRecordingThread")).map(([key, label, description]) => <SwitchField key={key} label={label}
        description={key === "waitForFirstUpdate" ? firstUpdateOverride(settings) ?? description
          : key === "onlyVoiceThread" && !settings.voiceThreadId ? "Requires a default thread."
          : key === "recognitionCues" && !desktop ? "Play tones for recording, recognition results, and Realtime calls." : description}
        checked={settings[key] === true} disabled={state.pending}
        onCheckedChange={value => update({ [key]: value })} />)}
    </SettingsSection>
    <SettingsSection title="Audio and timing" card>
      <VoiceMicrophone store={store} native={native} pending={state.pending} />
      <VoiceTextSetting label="Long dictation timeout (minutes)" description={desktop
        ? "Maximum time before Keep listening finishes and sends. Toggling it does not restart this limit."
        : "Maximum time after Keep listening is first enabled. Pauses and toggling it do not restart this limit."}
        value={String(settings.longDictationTimeoutMs / 60_000)} min={1} max={1440} disabled={state.pending || recordingWork}
        onSave={value => store.update({ longDictationTimeoutMs: Number(value) * 60_000 })} />
      {numbers.filter(([key]) => !desktop || key !== "startupPreRollMs").map(([key, label, min, max, description]) => <VoiceTextSetting key={key} label={label}
        description={key === "cueGain" && !desktop ? "Volume of recognition and Realtime call cues." : description} value={String(settings[key])} min={min} max={max}
        disabled={state.pending || (recordingWork && key.startsWith("recognition"))} onSave={value => store.update({ [key]: Number(value) })} />)}
      {isAndroidClient() && <SettingsField label="Realtime audio routing"
        description="Applies to your next call. Media output pairs Android’s selected speaker or Bluetooth headset with the phone mic. Speakers may echo. Disconnecting can end the call.">
        <NativeSelect value={settings.realtimeAudioRouting} disabled={state.pending}
          onChange={event => update({ realtimeAudioRouting: event.currentTarget.value as NativeVoiceSettings["realtimeAudioRouting"] })}>
          <option value="automatic">Automatic</option>
          <option value="media_phone_mic">Media output + phone mic</option>
        </NativeSelect>
      </SettingsField>}
    </SettingsSection>
    {!desktop && native.recovery.length ? <SettingsSection title="Pending input recovery" card>
      {native.recovery.some(input => input.status === "prepared") && <p>Inputs waiting for a client connection send automatically when it returns.</p>}
      <p>These inputs may have reached Sedes. Resume checks delivery and retries the same input if needed.
        Discard removes the saved input from this device; it cannot withdraw input already received.</p>
      {native.recovery.map(input => <div key={input.mutationId} className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="break-words">{application.snapshot?.threads.find(thread => thread.id === input.threadId)?.title.text.trim() || input.threadId}</p>
          <p className="text-sm text-muted-foreground">{input.status === "prepared" ? "Waiting for client connection" : input.status === "uncertain" ? "Outcome uncertain" : "Reconciling input"}
            {input.cancelled ? " · Cancelled; checking receipt only" : ""} · {input.mutationId.slice(0, 8)}</p>
        </div>
        <div className="flex shrink-0 gap-2">
          <Button variant="outline" disabled={state.pending} onClick={() => { void store.run(() => store.plugin.discardInput({ ...store.commandContext(), mutationId: input.mutationId })).catch(() => undefined); }}>Discard</Button>
          <Button disabled={state.pending || Boolean(realtime)} onClick={() => { void store.run(() => store.plugin.resumeInput({ ...store.commandContext(), mutationId: input.mutationId })).catch(() => undefined); }}>Resume input</Button>
        </div>
      </div>)}
    </SettingsSection> : null}
    {native.queue.droppedCount ? <Callout>{native.queue.droppedCount} automatic voice items were dropped because the queue was full or the item became ineligible.</Callout> : null}
    <ThreadPicker threads={threads} open={picker} onOpenChange={setPicker} title="Default thread"
      description={defaultThreadHelp}
      selectedThreadId={settings.voiceThreadId} pinned={{ threadId: settings.voiceThreadId, label: "Current default thread" }} onSelect={thread => update({ voiceThreadId: thread.id, voiceThreadTitle: nativeThreadTitle(thread.title.text) })} />
  </SettingsPage>;
}

function RealtimeAccountSettings({ controls }: { controls: ApplicationPreferenceControls }): React.JSX.Element {
  const account = useRealtimePreferences(controls);
  return <>
    <SettingsField label="Speech eagerness"
      description="Low gives you more time to finish. High lets GPT-Live reply sooner. Applies to new calls on all your devices connected to this server.">
      <NativeSelect value={account.preferences?.realtimeSpeechEagerness ?? ""} disabled={!account.preferences || account.saving}
        onChange={event => void account.update({ realtimeSpeechEagerness: realtimeSpeechEagernessSchema.parse(event.currentTarget.value) })}>
        {!account.preferences ? <option value="" disabled>{account.error ? "Unavailable" : "Loading…"}</option> : null}
        {realtimeSpeechEagernessSchema.options.map(value => (
          <option key={value} value={value}>{realtimeSpeechEagernessLabels[value]}{value === "medium" ? " (default)" : ""}</option>
        ))}
      </NativeSelect>
    </SettingsField>
    <SettingsField label="Call voice" description="The voice you hear on new GPT and default thread calls across your devices on this server.">
      <NativeSelect value={account.preferences?.realtimeCallVoice ?? ""} disabled={!account.preferences}
        className={account.preferences && account.saving ? "pointer-events-none opacity-(--disabled-opacity)" : undefined}
        {...pendingPickerProps(account.saving)}
        onChange={event => { if (!account.saving) account.selectCallVoice(event.currentTarget.value); }}>
        {!account.preferences ? <option value="" disabled>{account.error ? "Unavailable" : "Loading…"}</option> : null}
        <CallVoiceOptions />
      </NativeSelect>
    </SettingsField>
    <SettingsField label="Conversational tone" description="Choose how GPT-Live sounds on new calls across your devices. Replies stay brief in every tone.">
      <NativeSelect value={account.preferences?.realtimeConversationalTone ?? ""} disabled={!account.preferences}
        className={account.preferences && account.saving ? "pointer-events-none opacity-(--disabled-opacity)" : undefined}
        {...pendingPickerProps(account.saving)}
        onChange={event => { if (!account.saving) account.selectConversationalTone(event.currentTarget.value); }}>
        {!account.preferences ? <option value="" disabled>{account.error ? "Unavailable" : "Loading…"}</option> : null}
        <ConversationalToneOptions />
      </NativeSelect>
    </SettingsField>
    <SettingsField label="GPT call model" description="Used for new GPT calls and Intelligent delegation across your devices on this server.">
      <NativeSelect value={account.preferences?.realtimeResponsesModel ?? ""} disabled={!account.preferences || account.saving}
        onChange={event => account.selectModel(realtimeResponsesModelSchema.parse(event.currentTarget.value))}>
        {!account.preferences ? <option value="" disabled>{account.error ? "Unavailable" : "Loading…"}</option> : null}
        {realtimeResponsesModelSchema.options.map(model => <option key={model} value={model}>{realtimeResponsesModelLabels[model]}</option>)}
      </NativeSelect>
    </SettingsField>
    <SettingsField label="GPT call reasoning effort" description="Applies to new GPT calls and Intelligent delegation.">
      <ReasoningEffortSelect account={account} />
    </SettingsField>
    <SettingsField label="Speech sent to thread"
      description={account.preferences?.realtimeDelegationSpeech === "intelligent"
        ? intelligentDelegationHelp(account.preferences.realtimeResponsesModel)
        : "In new default thread calls, Latest utterance starts over after pauses longer than one second, even on Low. Choose All speech since last delegation to include earlier words."}>
      <NativeSelect className="max-[359px]:[&_select]:text-sm"
        value={account.preferences?.realtimeDelegationSpeech ?? ""} disabled={!account.preferences || account.saving}
        onChange={event => void account.update({ realtimeDelegationSpeech: realtimeDelegationSpeechSchema.parse(event.currentTarget.value) })}>
        {!account.preferences ? <option value="" disabled>{account.error ? "Unavailable" : "Loading…"}</option> : null}
        {realtimeDelegationSpeechSchema.options.map(value => <option key={value} value={value}>{delegationSpeechLabels[value]}</option>)}
      </NativeSelect>
    </SettingsField>
    <SwitchField label="Answer casual questions in the call"
      checked={account.preferences?.realtimeAnswerCasualQuestions ?? false}
      description="In default thread calls, requests that need thread context, tools, current information, or actions still go to the thread."
      disabled={!account.preferences || account.saving}
      onCheckedChange={realtimeAnswerCasualQuestions => void account.update({ realtimeAnswerCasualQuestions })} />
    <SettingsField label="Spoken replies" description="Applies to new default thread calls. Enable both voice tools on the thread to use Agent tool replies.">
      <NativeSelect className="max-[359px]:[&_select]:text-sm"
        value={account.preferences?.realtimeReplyMode ?? ""} disabled={!account.preferences || account.saving}
        onChange={event => void account.update({ realtimeReplyMode: realtimeReplyModeSchema.parse(event.currentTarget.value) })}>
        {!account.preferences ? <option value="" disabled>{account.error ? "Unavailable" : "Loading…"}</option> : null}
        {realtimeReplyModeSchema.options.map(value => <option key={value} value={value}>{replyModeLabels[value]}</option>)}
      </NativeSelect>
    </SettingsField>
    {account.preferences?.realtimeReplyMode === "agent_tool" && (
      <SwitchField label="Acknowledge handoffs" checked={account.preferences.realtimeHandoffAcknowledgment}
        description="Let GPT-Live acknowledge a request as it starts handing it off. Applies to new default thread calls."
        disabled={account.saving}
        onCheckedChange={realtimeHandoffAcknowledgment => void account.update({ realtimeHandoffAcknowledgment })} />
    )}
    <SettingsField label="Call startup" description={account.preferences && callStartupHelp(account.preferences.realtimeCallStartup)}>
      <NativeSelect value={account.preferences?.realtimeCallStartup ?? ""} disabled={!account.preferences}
        className={account.preferences && account.saving ? "pointer-events-none opacity-(--disabled-opacity)" : undefined}
        {...pendingPickerProps(account.saving)}
        onChange={event => { if (!account.saving) account.selectCallStartup(event.currentTarget.value); }}>
        {!account.preferences ? <option value="" disabled>{account.error ? "Unavailable" : "Loading…"}</option> : null}
        <CallStartupOptions />
      </NativeSelect>
    </SettingsField>
    {account.preferences?.realtimeCallStartup === "speech" && <>
      <SwitchField label="Standby" checked={account.preferences.realtimeStandbyEnabled}
        description="Pause GPT-Live during quiet periods. Speak to resume the same call. Applies to new calls on this server."
        disabled={account.saving}
        onCheckedChange={realtimeStandbyEnabled => void account.update({ realtimeStandbyEnabled })} />
      <VoiceTextSetting label="Standby after (seconds)"
        value={String(account.preferences.realtimeStandbySeconds)}
        disabled={!account.preferences.realtimeStandbyEnabled || account.saving}
        min={realtimeStandbySeconds.minimum} max={realtimeStandbySeconds.maximum}
        onSave={value => account.update({ realtimeStandbySeconds: Number(value) })} />
    </>}
    <VoiceTextSetting label="Disconnect after inactivity (minutes)"
      description="Time without new transcription from you or GPT-Live. Applies to new calls on this server."
      value={account.preferences ? String(account.preferences.realtimeInactivityMinutes) : ""}
      disabled={!account.preferences || account.saving} min={realtimeInactivityMinutes.minimum} max={realtimeInactivityMinutes.maximum}
      onSave={value => account.update({ realtimeInactivityMinutes: Number(value) })} />
    <RealtimePreferenceError account={account} />
  </>;
}

function SpeechProviderSettings({ store, native, pending, recordingWork }: { store: NativeVoiceStore; native: NativeVoiceState; pending: boolean; recordingWork: boolean }) {
  const settings = native.settings, speech = native.speech, catalog = speech.catalog;
  const realtime = settings.audioMode === "realtime";
  useEffect(() => {
    if (!realtime && settings.speechEndpoint && speech.credentialConfigured) {
      // Native checks freshness and publishes the result later; catalog updates must not restart this check.
      void store.checkSpeechCatalog().catch(() => undefined);
    }
  }, [store, native.connectionGeneration, realtime, settings.speechProvider, settings.speechEndpoint, speech.credentialConfigured]);
  const update = (patch: Partial<NativeVoiceSettings>) => store.update(patch);
  const speed = catalog?.speed;
  const android = isAndroidClient();
  const supportsOpus = settings.speechProvider === "openai" ? false : catalog?.source === "server"
    ? catalog.audioInputFormats[settings.sttModel]?.binaryOpus : undefined;
  const compressedQuality = speech.audioQuality !== "original";
  const unsupportedQuality = compressedQuality && supportsOpus === false;
  const unknownQualitySupport = supportsOpus === undefined;
  const pendingQualityLabel = speech.catalogStatus === "loading" ? "checking support…" : "support unverified";
  return <SettingsSection title="Speech provider" description="Voices are AI-generated." card>
    <SettingsField label="Provider">
      <NativeSelect value={settings.speechProvider} disabled={pending || recordingWork} onChange={event => {
        const provider = event.target.value as NativeVoiceSettings["speechProvider"];
        void update(provider === "openai" ? { speechProvider: provider, speechEndpoint: "https://api.openai.com/v1", sttModel: "gpt-live-transcribe", ttsModel: "gpt-4o-mini-tts", ttsVoice: "coral", ttsSpeed: 1 }
          : { speechProvider: provider, speechEndpoint: "", sttModel: "", ttsModel: "", ttsVoice: "", ttsSpeed: 1 }).catch(() => undefined);
      }}><option value="openai">OpenAI</option><option value="server">Own speech server</option></NativeSelect>
    </SettingsField>
    {settings.speechProvider === "openai" ? <p className="text-sm text-muted-foreground">OpenAI API · https://api.openai.com/v1</p> :
      <VoiceTextSetting label="Speech API endpoint" type="url" value={settings.speechEndpoint} disabled={pending || recordingWork}
        description="API URL including /v1. Use HTTP only on a trusted network."
        onSave={speechEndpoint => update({ speechEndpoint })} />}
    <SettingsField label="Speech credential" description={speech.credentialConfigured ? "Saved securely on this device." : settings.speechProvider === "openai" ? "Add an OpenAI API key." : "Add your server's bearer token."}>
      <Button variant="outline" disabled={pending || recordingWork || !settings.speechEndpoint} onClick={() => {
        void store.run(() => store.plugin.openSpeechCredentialDialog(store.commandContext())).catch(() => undefined);
      }}>Manage speech credential</Button>
    </SettingsField>
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" aria-label="Refresh models and voices" disabled={pending || speech.catalogStatus === "loading" || !settings.speechEndpoint || !speech.credentialConfigured} onClick={() => {
        void store.run(() => store.plugin.refreshSpeechCatalog({ ...store.commandContext(), force: true })).catch(() => undefined);
      }}>{speech.catalogStatus === "loading" ? "Refreshing…" : "Refresh"}</Button>
      {speech.catalogStatus === "error" ? <p role="status">{speech.error ?? "Couldn’t refresh."}</p> : null}
    </div>
    <VoiceChoiceSetting label="Recognition model" value={settings.sttModel} disabled={pending || recordingWork} options={catalog?.sttModels} onSave={sttModel => update({ sttModel })} />
    {android ? <SettingsField label="Upload quality" error={unsupportedQuality
      ? "This server or recognition model does not advertise Opus support. Choose Original to record, or select a supported server and model."
      : undefined} description={unknownQualitySupport
        ? speech.catalogStatus === "loading"
          ? "Checking this model’s Opus support. Your saved quality is unchanged."
          : "Opus support is unverified. Refresh models and voices to check. Your saved quality is unchanged."
        : supportsOpus
        ? "Saved on this device. Original preserves captured audio; Opus uses less mobile data. Applies to new recordings and explicit retries of saved audio."
        : "Original audio works with the standard speech protocol. Compressed choices require advertised server support."}>
      <NativeSelect value={speech.audioQuality} disabled={pending || recordingWork} onChange={event => {
        void store.setSpeechAudioQuality(event.target.value as NativeVoiceState["speech"]["audioQuality"]).catch(() => undefined);
      }}>
        <option value="original">Original (PCM)</option>
        {supportsOpus ? <><option value="opus_high">High (Opus, 64 kbps)</option><option value="opus_low">Low bandwidth (Opus, 24 kbps)</option></> : null}
        {unsupportedQuality ? <option value={speech.audioQuality} disabled>{speech.audioQuality === "opus_high" ? "High" : "Low bandwidth"} (unavailable)</option> : null}
        {compressedQuality && unknownQualitySupport ? <option value={speech.audioQuality} disabled>{speech.audioQuality === "opus_high" ? "High" : "Low bandwidth"} ({pendingQualityLabel})</option> : null}
      </NativeSelect>
    </SettingsField> : null}
    <VoiceChoiceSetting label="Speech model" value={settings.ttsModel} disabled={pending} options={catalog?.ttsModels} onSave={ttsModel => update({ ttsModel })} />
    <VoiceChoiceSetting label="Speech voice" value={settings.ttsVoice} disabled={pending} options={catalog?.voices} onSave={ttsVoice => update({ ttsVoice })} />
    <VoiceTextSetting label="Speech speed" value={String(settings.ttsSpeed)} disabled={pending} min={Math.max(0.25, speed?.min ?? 0.25)} max={Math.min(4, speed?.max ?? 4)} step={0.05}
      description={speed ? "1 is normal speed." : "1 is normal speed. Model support is unverified."} onSave={ttsSpeed => update({ ttsSpeed: Number(ttsSpeed) })} />
    {catalog && !catalog.formats.includes("pcm") ? <p className="text-sm text-muted-foreground">Playback requires PCM audio; model support is unverified.</p> : null}
  </SettingsSection>;
}

function VoiceChoiceSetting({ label, value, disabled, options = [], onSave }: {
  label: string; value: string; disabled: boolean; options?: string[] | undefined; onSave: (value: string) => Promise<void>;
}) {
  const touch = useTouchDensity();
  const controlId = useId();
  const customWasOpen = useRef(false);
  const [custom, setCustom] = useState(false);
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState<string>();
  useEffect(() => { setDraft(value); setError(undefined); setCustom(false); }, [value]);
  useEffect(() => {
    if (!custom && customWasOpen.current) document.getElementById(controlId)?.focus();
    customWasOpen.current = custom;
  }, [custom, controlId]);
  const save = async (next: string) => {
    const id = next.trim();
    if (!id) { setError("Enter an ID."); return; }
    try { if (id !== value) await onSave(id); setError(undefined); setCustom(false); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not save."); }
  };
  // Prefix IDs so the custom-entry action cannot collide with a provider's model or voice ID.
  const choices = options.map(option => ({ value: `id:${option}`, label: option }));
  if (value && !options.includes(value)) choices.unshift({ value: `id:${value}`, label: value });
  return <SettingsField id={controlId} label={label} error={error}>
    {custom ? <div className="flex min-w-0 flex-wrap gap-2">
      <Input className="min-w-0 flex-1" value={draft} disabled={disabled} autoComplete="off" autoFocus
        onChange={event => setDraft(event.target.value)} onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") { event.preventDefault(); void save(draft); }
          if (event.key === "Escape") { event.preventDefault(); setDraft(value); setError(undefined); setCustom(false); }
        }} />
      <Button variant="outline" aria-label={`Save ${label}`} disabled={disabled || !draft.trim()} onClick={() => void save(draft)}>Save</Button>
      <Button variant="ghost" aria-label={`Cancel custom ${label.toLowerCase()}`} disabled={disabled}
        onClick={() => { setDraft(value); setError(undefined); setCustom(false); }}>Cancel</Button>
    </div> : <SearchableSelect label={label} searchLabel={`Search ${label.toLowerCase()} options`} emptyLabel="No matching options"
      value={`id:${value}`} placeholder={`Choose ${label.toLowerCase()}`} options={[...choices, { value: "custom", label: "Custom…", pinned: true }]}
      presentation={touch ? "dialog" : "popover"} disabled={disabled} onValueChange={next => {
        setError(undefined);
        if (next === "custom") { setDraft(value); setCustom(true); }
        else void save(next.slice(3));
      }} />}
  </SettingsField>;
}

function VoiceTextSetting({ label, description, value, disabled, onSave, min, max, step = 1, type = "text" }: {
  label: string; description?: string; value: string; disabled: boolean; onSave: (value: string) => Promise<void>; min?: number; max?: number;
  step?: number; type?: "text" | "url";
}) {
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState<string>();
  useEffect(() => { setDraft(value); setError(undefined); }, [value]);
  const save = async () => {
    if (min !== undefined && (draft.trim() === "" || !Number.isFinite(Number(draft)) || (step === 1 && !/^\d+$/.test(draft)) || Number(draft) < min || Number(draft) > max!)) {
      setError(`Enter ${step === 1 ? "a whole number" : "a number"} from ${min} to ${max}.`); return;
    }
    try { await onSave(draft.trim()); setError(undefined); } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not save."); }
  };
  return <SettingsField label={label} description={description} error={error}>
    <div className="flex min-w-0 gap-2"><Input value={draft} disabled={disabled} type={min === undefined ? type : "number"} min={min} max={max} step={min === undefined ? undefined : step}
      onChange={event => setDraft(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void save(); } }} />
      <Button variant="outline" aria-label={`Save ${label}`} disabled={disabled || draft === value} onClick={() => void save()}>Save</Button></div>
  </SettingsField>;
}
/** The Field's label names this button together with its current choice. */
function VoiceThreadButton({ disabled, onClick, children }: { disabled: boolean; onClick: () => void; children: string }) {
  const control = useFieldControl<{ id?: string; "aria-describedby"?: string; "aria-labelledby"?: string }>({}, { labelledBy: true });
  const valueId = control.id ? `${control.id}-value` : undefined;
  return <Button variant="outline" className="min-w-0 max-w-full" id={control.id} aria-describedby={control["aria-describedby"]}
    aria-labelledby={valueId && control["aria-labelledby"] ? `${control["aria-labelledby"]} ${valueId}` : undefined} disabled={disabled} onClick={onClick}>
    <span id={valueId} className="truncate">{children}</span></Button>;
}
