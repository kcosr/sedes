import { useEffect, useState, type RefObject } from "react";
import { Button } from "@client/components/ui/button";
import {
  Dialog,
  DialogAlert,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogSection,
  DialogTitle,
} from "@client/components/ui/dialog";
import { RadioGroup, RadioGroupItem } from "@client/components/ui/radio-group";
import type { NormalizedThreadAgentToolPolicy } from "../../../shared/protocol/conversation.js";
import {
  delegationModeSchema,
  requiredDelegationTools,
  type DelegationMode,
  type DelegationSettings,
} from "../../../shared/protocol/delegation.js";
import type { ApiClient } from "../../api/ApiClient.js";
import { messageFrom } from "../../stores/ApplicationClientStore.js";

const labels: Record<DelegationMode, string> = {
  off: "Off",
  notify: "Notify only",
  questions: "Answer questions",
  decide: "Answer questions and decide one-time tool requests",
};

const decisions = { allow_once: "Allow once", deny: "Deny", answer: "Answer questions" };
const outcomes = { accepted: "Accepted", uncertain: "Outcome unknown", rejected: "Rejected" };

function RecentDecisions({ recent }: Pick<DelegationSettings, "recent">) {
  return (
    <DialogSection title="Recent agent decisions">
      {recent.length === 0
        ? <p className="text-muted-foreground">No agent decisions for this thread.</p>
        : <ol className="divide-y divide-border">
            {recent.map((entry, index) => (
              <li key={index} className="space-y-1 py-2 [overflow-wrap:anywhere]">
                <p><strong>{decisions[entry.decision]}</strong> · {outcomes[entry.status]} ·{" "}
                  <time dateTime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time>
                </p>
                <p>
                  <bdi title={entry.responderThreadId}>{entry.responderTitle || entry.responderThreadId}</bdi>
                  {" responded to "}
                  <bdi title={entry.workerThreadId}>{entry.workerTitle || entry.workerThreadId}</bdi>
                </p>
                {entry.reason && <p className="text-muted-foreground" dir="auto">{entry.reason}</p>}
              </li>
            ))}
          </ol>}
    </DialogSection>
  );
}

/** Independent from Agent tools so a user can revoke while a thread is busy. */
export function ThreadDelegationDialog({ api, threadId, title, agentTools, onClose, returnFocusRef }: {
  readonly api: Pick<ApiClient, "getThreadDelegation" | "setThreadDelegation">;
  readonly threadId: string;
  readonly title: string;
  readonly agentTools: NormalizedThreadAgentToolPolicy;
  readonly onClose: () => void;
  readonly returnFocusRef: RefObject<HTMLElement | null>;
}) {
  const [settings, setSettings] = useState<DelegationSettings>();
  const [mode, setMode] = useState<DelegationMode>("off");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [generation, setGeneration] = useState(0);

  useEffect(() => {
    const abort = new AbortController();
    setSettings(undefined);
    setError("");
    void api.getThreadDelegation(threadId, abort.signal).then(result => {
      if (abort.signal.aborted) return;
      setSettings(result);
      setMode(result.mode);
    }).catch(cause => {
      if (!abort.signal.aborted) setError(messageFrom(cause));
    });
    return () => abort.abort();
  }, [api, threadId, generation]);

  const required = requiredDelegationTools(mode);
  const missing = required.filter(id => settings?.missingTools.includes(id));
  const catalog = agentTools.groups.flatMap(group => group.tools);
  const toolNames = (ids: readonly string[]) => ids.map(id => catalog.find(tool => tool.id === id)?.label.text ?? id).join(" · ");
  const canSave = settings && settings.mode !== mode && !saving && !error && !missing.length;
  async function save() {
    if (!settings || !canSave) return;
    setSaving(true);
    try {
      await api.setThreadDelegation(threadId, { mode, expectedRevision: settings.revision });
      onClose();
    } catch (cause) {
      // The grant may have changed elsewhere. Never retry against a newer
      // revision without displaying the saved mode to the user first.
      setError(messageFrom(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={next => { if (!next && !saving) onClose(); }}>
      <DialogContent layer="over-dialog" returnFocusRef={returnFocusRef} dismissible={!saving}>
        <DialogHeader>
          <DialogTitle>Worker requests</DialogTitle>
          <DialogDescription>For “{title}” only. Forks and new workers start with this setting off.</DialogDescription>
        </DialogHeader>
        <DialogBody>
          {error && <DialogAlert tone="danger" action={
            <Button type="button" variant="outline" size="sm" onClick={() => setGeneration(value => value + 1)}>Reload</Button>
          }>{error}</DialogAlert>}
          {!settings && !error && <p role="status">Loading worker requests…</p>}
          {settings && <>
            <DialogSection title="Handle requests from my workers"
              description="Applies when this thread creates a worker and starts it with a result callback (thread.send). You can still respond directly.">
              <RadioGroup aria-label="Handle requests from my workers" value={mode} disabled={saving || !!error}
                onValueChange={value => setMode(delegationModeSchema.parse(value))} className="gap-0">
                {delegationModeSchema.options.map(value => (
                  <label key={value} className="flex cursor-pointer items-center gap-3 py-2">
                    <RadioGroupItem value={value} />
                    {labels[value]}
                  </label>
                ))}
              </RadioGroup>
              {mode !== "off" && <p>This thread gets a notice when a worker needs input. Its own provider may still ask for permission.</p>}
              {required.length > 0 && <>
                <DialogAlert tone={mode === "decide" ? "warning" : "info"}>
                  {mode === "decide"
                    ? "Worker questions and commands can enter this thread’s provider history. The agent can approve a command once, even if it deletes files, or deny it."
                    : "Worker questions can enter this thread’s provider history. The agent can answer eligible questions on your behalf."}
                </DialogAlert>
                {missing.length
                  ? <DialogAlert tone="warning" role="status">
                      Enable the missing tools under <strong>Agent tools… → Threads</strong>.
                      <p className="[overflow-wrap:anywhere]">{toolNames(missing)}</p>
                    </DialogAlert>
                  : <div className="text-muted-foreground">
                      Enabled under Agent tools… → Threads
                      <p className="[overflow-wrap:anywhere]">{toolNames(required)}</p>
                    </div>}
                {agentTools.runtimeAvailability.availability === "unavailable" && (
                  <DialogAlert tone="warning">{agentTools.runtimeAvailability.reason.text}</DialogAlert>
                )}
              </>}
            </DialogSection>
            <RecentDecisions recent={settings.recent} />
          </>}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="button" onClick={() => void save()} disabled={!canSave}>{saving ? "Saving…" : "Save"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
