import { notificationEventOptions } from "../app/notification-events.js";
import { NotificationRecipientField } from "./settings/NotificationRecipientField.js";
import type { ApplicationClientStore } from "../stores/ApplicationClientStore.js";
import { useEffect, useId, useRef, useState } from "react";
import type {
  NotificationSettings,
  VoiceAction,
} from "../../shared/protocol/notification.js";
import { ApiError } from "../api/ApiClient.js";
import { useDirtyNavigationGuard } from "../app/use-dirty-navigation-guard.js";
import {
  type NotificationSettingsStore,
  useNotificationSettings,
} from "../stores/NotificationSettingsStore.js";
import { Button } from "@client/components/ui/button";
import { Callout } from "@client/components/ui/callout";
import { Checkbox } from "@client/components/ui/checkbox";
import { DiscardChangesDialog } from "@client/components/ui/discard-changes-dialog";
import { Input } from "@client/components/ui/input";
import { Switch } from "@client/components/ui/switch";
import { Label } from "@client/components/ui/label";
import { Textarea } from "@client/components/ui/textarea";
import { SaveBar } from "./settings/SaveBar.js";
import {
  SettingsActionRow,
  SettingsField,
  SwitchField,
} from "./settings/SettingsField.js";
import { SettingsPage } from "./settings/SettingsPage.js";
import { SettingsSection } from "./settings/SettingsSection.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";

const assistantResultPhaseOptions = [
  { value: "provisional", label: "Provisional" },
  { value: "partial", label: "Partial" },
  { value: "unclassified", label: "Unclassified" },
  { value: "final", label: "Final" },
] as const;
interface Draft {
  base: NotificationSettings;
  settings: NotificationSettings;
  argumentsText: string;
  timeout: string;
}
type TestResult =
  | { readonly tone: "success"; readonly message: string }
  | { readonly tone: "danger"; readonly message: string };

function draftFrom(settings: NotificationSettings): Draft {
  return {
    base: settings,
    settings,
    argumentsText: settings.arguments.join("\n"),
    timeout: String(settings.timeoutSeconds),
  };
}

function sortedKey(values: readonly string[]): string {
  return [...values].sort().join(" ");
}

/** Whether the draft differs from the saved settings in anything it can save. */
function draftChanged(draft: Draft, saved: NotificationSettings): boolean {
  const base = draftFrom(saved);
  return (
    draft.settings.enabled !== saved.enabled ||
    draft.settings.scriptPath !== saved.scriptPath ||
    draft.settings.recipientThreadId !== saved.recipientThreadId ||
    draft.settings.allowRecipientVoice !== saved.allowRecipientVoice ||
    draft.settings.defaultReplyView !== saved.defaultReplyView ||
    draft.argumentsText !== base.argumentsText ||
    draft.timeout !== base.timeout ||
    notificationEventOptions.some(({ value }) =>
      draft.settings.delivery[value].sendToThread !== saved.delivery[value].sendToThread ||
      draft.settings.delivery[value].sendToThreadMainOnly !== saved.delivery[value].sendToThreadMainOnly ||
      draft.settings.delivery[value].script !== saved.delivery[value].script ||
      draft.settings.delivery[value].voice !== saved.delivery[value].voice) ||
    sortedKey(draft.settings.assistantResultPhases) !==
      sortedKey(saved.assistantResultPhases)
  );
}

class TimeoutInputError extends Error {}

export function NotificationSettingsPage({
  store, applicationStore,
}: {
  readonly applicationStore?: ApplicationClientStore;
  readonly store: NotificationSettingsStore;
}): React.JSX.Element {
  const state = useNotificationSettings(store);
  const [draft, setDraft] = useState<Draft>();
  const [saveError, setSaveError] = useState("");
  const [timeoutError, setTimeoutError] = useState("");
  const [savedAt, setSavedAt] = useState<number>();
  const [testResult, setTestResult] = useState<TestResult>();
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const timeoutInput = useRef<HTMLInputElement>(null);
  const phasesLabel = useId();
  const mainOnlyHint = useId();
  useEffect(() => {
    void store.refresh();
  }, [store]);
  useEffect(() => {
    if (state.settings && (!draft || (draft.base.revision !== state.settings.revision && !draftChanged(draft, draft.base)))) {
      setDraft(draftFrom(state.settings));
    }
  }, [draft, state.settings]);
  const edit = (next: (value: Draft) => Draft) => {
    setSaveError("");
    setTestResult(undefined);
    setDraft((value) => (value ? next(value) : value));
  };
  const patch = (change: Partial<NotificationSettings>) =>
    edit((value) => ({ ...value, settings: { ...value.settings, ...change } }));
  const scriptInput = () => {
    if (!draft) throw new Error("Notification settings are still loading.");
    const timeoutSeconds = Number(draft.timeout);
    if (
      !Number.isInteger(timeoutSeconds) ||
      timeoutSeconds < 1 ||
      timeoutSeconds > 300
    )
      throw new TimeoutInputError(
        "Timeout must be a whole number between 1 and 300 seconds.",
      );
    return {
      scriptPath: draft.settings.scriptPath.trim(),
      arguments:
        draft.argumentsText === "" ? [] : draft.argumentsText.split("\n"),
      timeoutSeconds,
    };
  };
  const invalidTimeout = (cause: unknown): boolean => {
    if (!(cause instanceof TimeoutInputError)) return false;
    setTimeoutError(cause.message);
    timeoutInput.current?.focus();
    return true;
  };
  const reload = async () => {
    await store.refresh();
    const latest = store.getSnapshot().settings;
    if (!latest) return;
    setDraft(draftFrom(latest));
    setSaveError("");
    setTimeoutError("");
    setTestResult(undefined);
  };
  const save = async () => {
    if (!draft) return;
    setSaveError("");
    setTestResult(undefined);
    setSaving(true);
    try {
      const result = await store.save({
        ...scriptInput(),
        enabled: draft.settings.enabled,
        recipientThreadId: draft.settings.recipientThreadId,
        allowRecipientVoice: draft.settings.allowRecipientVoice,
        defaultReplyView: draft.settings.defaultReplyView,
        delivery: draft.settings.delivery,
        assistantResultPhases: draft.settings.assistantResultPhases,
        expectedRevision: draft.settings.revision,
      });
      setDraft(draftFrom(result));
      setSavedAt(Date.now());
    } catch (cause) {
      if (invalidTimeout(cause)) return;
      setSaveError(
        cause instanceof ApiError && cause.code === "conflict"
          ? "Notification settings changed in another session. Reload saved settings and review them before saving again."
          : errorMessage(cause),
      );
    } finally {
      setSaving(false);
    }
  };
  const test = async () => {
    setTestResult(undefined);
    setTesting(true);
    try {
      const result = await store.test(scriptInput());
      setTestResult(
        result.success
          ? {
              tone: "success",
              message: "Test notification script completed successfully.",
            }
          : {
              tone: "danger",
              message: [
                result.error ??
                  (result.timedOut
                    ? "Test notification script timed out."
                    : `Test notification script failed (exit ${result.exitCode ?? "unknown"}).`),
                result.stderr,
              ]
                .filter(Boolean)
                .join("\n"),
            },
      );
    } catch (cause) {
      if (!invalidTimeout(cause)) {
        setTestResult({ tone: "danger", message: errorMessage(cause) });
      }
    } finally {
      setTesting(false);
    }
  };
  const saved = state.settings;
  const dirty = Boolean(draft && draftChanged(draft, draft.base));
  // Leaving while this form saves is allowed. Quick settings shares
  // the store's pending state but saves none of these edits.
  const guard = useDirtyNavigationGuard(dirty && !saving);
  const description =
    "Choose how to deliver each event across your clients. Changes apply when you save.";
  if (!draft)
    return (
      <SettingsPage title="Notifications" description={description}>
        {state.error ? (
          <Callout
            tone="danger"
            role="alert"
            action={
              <Button variant="outline" size="sm" onClick={() => void store.refresh()}>
                Retry
              </Button>
            }
          >
            {state.error}
          </Callout>
        ) : (
          <p className="settings-loading" role="status">
            Loading notification settings…
          </p>
        )}
      </SettingsPage>
    );
  const pending = state.pending || testing;
  const changedElsewhere = saved && saved.revision !== draft.settings.revision;
  return (
    <SettingsPage title="Notifications" description={description}>
      {state.settings?.enabled && state.settings.silenced ? (
        <Callout tone="info" role="status" title="Notifications paused">
          Turn on Notifications in Quick settings to resume. Resuming sends only new
          events.
        </Callout>
      ) : null}
      {changedElsewhere ? (
        <Callout
          tone="warning"
          role="status"
          title="Saved settings changed"
          action={
            <Button variant="outline" size="sm" disabled={pending} onClick={() => void reload()}>
              Reload saved settings
            </Button>
          }
        >
          Reload them before saving to avoid overwriting another change.
        </Callout>
      ) : null}
      <SettingsSection title="Delivery" card>
        <SwitchField
          id="notifications-enabled"
          label="Enable notifications"
          description="Deliver selected events to the enabled destinations."
          checked={draft.settings.enabled}
          disabled={pending}
          onCheckedChange={(enabled) => patch({ enabled })}
        />
        {applicationStore && <NotificationRecipientField applicationStore={applicationStore}
          selectedId={draft.settings.recipientThreadId} disabled={pending} onChange={recipientThreadId => {
            const delivery = { ...draft.settings.delivery };
            if (!recipientThreadId) {
              for (const { value } of notificationEventOptions) delivery[value] = { ...delivery[value], sendToThread: false };
            }
            patch({ recipientThreadId, delivery });
          }} />}
        <SwitchField id="allow-recipient-voice" label="Allow voice for the recipient’s reply"
          description="Use the device’s usual voice settings for a turn started by an automatic notification."
          checked={draft.settings.allowRecipientVoice} disabled={pending || !draft.settings.recipientThreadId}
          onCheckedChange={allowRecipientVoice => patch({ allowRecipientVoice })} />
        <SettingsField id="default-reply-view" label="Default reply view">
          <Select value={draft.settings.defaultReplyView} disabled={pending} onValueChange={value => {
            if (value === "full" || value === "summary") patch({ defaultReplyView: value });
          }}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="full">Full</SelectItem>
              <SelectItem value="summary">Summary when available</SelectItem>
            </SelectContent>
          </Select>
        </SettingsField>
        <SettingsField id="notification-script" label="Server script path">
          <Input
            value={draft.settings.scriptPath}
            placeholder="/usr/local/bin/sedes-notify"
            disabled={pending}
            spellCheck={false}
            onChange={(event) => patch({ scriptPath: event.target.value })}
          />
        </SettingsField>
        <SettingsField
          id="notification-arguments"
          label="Arguments (one per line)"
          description="Each line is one literal argument. Do not add shell quotes. Event details arrive as JSON on standard input."
        >
          <Textarea
            rows={3}
            value={draft.argumentsText}
            disabled={pending}
            spellCheck={false}
            onChange={(event) => {
              const argumentsText = event.target.value;
              edit((value) => ({ ...value, argumentsText }));
            }}
          />
        </SettingsField>
        <SettingsField
          id="notification-timeout"
          label="Timeout (seconds)"
          description="Between 1 and 300 seconds."
          error={timeoutError || undefined}
        >
          <Input
            ref={timeoutInput}
            type="number"
            min={1}
            max={300}
            step={1}
            value={draft.timeout}
            disabled={pending}
            onChange={(event) => {
              const timeout = event.target.value;
              setTimeoutError("");
              edit((value) => ({ ...value, timeout }));
            }}
          />
        </SettingsField>
        <SettingsActionRow
          title="Test the script"
          description="Runs the values above without saving, even when notifications are disabled or silenced. It sends sample metadata only, without assistant response text."
          actions={
            <Button
              variant="outline"
              disabled={pending || !draft.settings.scriptPath.trim()}
              onClick={() => void test()}
            >
              {testing ? "Testing…" : "Send test notification"}
            </Button>
          }
        />
        {testResult ? (
          <Callout
            tone={testResult.tone}
            role={testResult.tone === "danger" ? "alert" : "status"}
            className="notification-test-result"
          >
            {testResult.message}
          </Callout>
        ) : null}
      </SettingsSection>
      <SettingsSection
        title="Events"
        description={<>
          <span id={mainOnlyHint}>With <strong>Main only</strong>, the recipient gets events from ungrouped threads and each group’s main thread. Script and Voice are unaffected.</span>{" "}
          Each progress or partial update can start a recipient turn.
        </>}
        card
      >
        {notificationEventOptions.map((option) => {
          const delivery = draft.settings.delivery[option.value];
          const canListen = !["turn.progress", "turn.partial", "approval.requested", "input.requested", "question.requested"].includes(option.value);
          const patchDelivery = (change: Partial<typeof delivery>) => patch({
            delivery: { ...draft.settings.delivery, [option.value]: { ...delivery, ...change } },
          });
          return (
            <div className="notification-event" key={option.value} role="group" aria-labelledby={`event-${option.value}`}>
              <h3 id={`event-${option.value}`}>{option.label}</h3>
              <p className="settings-field-description">{option.description}</p>
              <div className="notification-event-channels">
                <div>
                  <Label htmlFor={`script-${option.value}`}>Script</Label>
                  <Switch id={`script-${option.value}`} aria-label={`Script: ${option.label}`} checked={delivery.script}
                    disabled={pending} onCheckedChange={script => patchDelivery({ script })} />
                </div>
                <div>
                  <Label htmlFor={`voice-${option.value}`}>Voice</Label>
                  <Select value={delivery.voice} disabled={pending} onValueChange={voice => patchDelivery({ voice: voice as VoiceAction })}>
                    <SelectTrigger id={`voice-${option.value}`} aria-label={`Voice: ${option.label}`}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">Off</SelectItem>
                      <SelectItem value="speak">Speak</SelectItem>
                      {canListen ? <SelectItem value="speakThenListen">Speak then listen</SelectItem> : null}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label htmlFor={`send-to-thread-${option.value}`}>Send to thread</Label>
                  <div className="notification-thread-options">
                    <Switch id={`send-to-thread-${option.value}`} aria-label={`Send to thread: ${option.label}`}
                      checked={delivery.sendToThread} disabled={pending || !draft.settings.recipientThreadId || option.value === "turn.summary_published"}
                      onCheckedChange={sendToThread => patchDelivery({ sendToThread })} />
                    {delivery.sendToThread && (
                      <Label>
                        Main only
                        <Switch aria-label={`Main only: ${option.label}`} aria-describedby={mainOnlyHint}
                          checked={delivery.sendToThreadMainOnly} disabled={pending}
                          onCheckedChange={sendToThreadMainOnly => patchDelivery({ sendToThreadMainOnly })} />
                      </Label>
                    )}
                  </div>
                </div>
              </div>
              {option.value === "turn.completed" ? (
                <div
                  className="settings-choice-group"
                  role="group"
                  aria-labelledby={phasesLabel}
                >
                  <span id={phasesLabel} className="settings-choice-group-label">
                    Response text
                  </span>
                  <div className="settings-choice-group-options">
                    {assistantResultPhaseOptions.map(({ value, label }) => (
                      <div className="settings-choice" key={value}>
                        <Checkbox
                          id={`notification-assistant-${value}`}
                          checked={draft.settings.assistantResultPhases.includes(value)}
                          disabled={pending || (!delivery.script && delivery.voice === "none")}
                          onCheckedChange={(checked) =>
                            patch({
                              assistantResultPhases: assistantResultPhaseOptions
                                .map((phase) => phase.value)
                                .filter((phase) =>
                                  phase === value
                                    ? checked === true
                                    : draft.settings.assistantResultPhases.includes(phase),
                                ),
                            })
                          }
                        />
                        <Label htmlFor={`notification-assistant-${value}`}>
                          {label}
                        </Label>
                      </div>
                    ))}
                  </div>
                  <p className="settings-field-description">Provisional and Partial response text may repeat text already spoken through Turn progress or Partial notifications.</p>
                </div>
              ) : null}
            </div>
          );
        })}
      </SettingsSection>
      <SaveBar
        dirty={dirty}
        saving={state.pending && !testing}
        savedAt={savedAt}
        error={saveError || undefined}
        saveLabel="Save notifications"
        saveDisabled={Boolean(changedElsewhere) || testing}
        onCancel={() => {
          if (!saved) return;
          setDraft(draftFrom(saved));
          setSaveError("");
          setTimeoutError("");
          setTestResult(undefined);
        }}
        onSave={() => void save()}
      />
      <DiscardChangesDialog
        open={Boolean(guard.pendingRoute)}
        onOpenChange={(open) => {
          if (!open) guard.cancel();
        }}
        description="Your notification settings have edits that have not been saved."
        discardLabel="Discard and leave"
        onDiscard={guard.discardAndContinue}
      />
    </SettingsPage>
  );
}
function errorMessage(cause: unknown): string {
  return cause instanceof Error
    ? cause.message
    : "Could not update notification settings.";
}
