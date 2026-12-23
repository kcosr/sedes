import { ArrowDown, ArrowUp, Plus, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  MAX_TEXT_HIGHLIGHT_RULES,
  MAX_TEXT_HIGHLIGHT_TERMS,
  MAX_TEXT_HIGHLIGHT_TERM_LENGTH,
  textHighlightColors,
  type TextHighlightColor,
  type TextHighlightSettings,
  type UpdateTextHighlightsRequest,
  updateTextHighlightsRequestSchema,
} from "../../../shared/protocol/text-highlights.js";
import { useDirtyNavigationGuard } from "../../app/use-dirty-navigation-guard.js";
import { type TextHighlightStore, useTextHighlights } from "../../stores/TextHighlightStore.js";
import { ProgressiveMarkdown } from "../conversation/ProgressiveMarkdown.js";
import { compileTextHighlights, type TextHighlightMatcher } from "../conversation/text-highlights.js";
import { Button } from "@client/components/ui/button";
import { Callout } from "@client/components/ui/callout";
import { DiscardChangesDialog } from "@client/components/ui/discard-changes-dialog";
import { Input } from "@client/components/ui/input";
import { NativeSelect } from "@client/components/ui/native-select";
import { Switch } from "@client/components/ui/switch";
import { Textarea } from "@client/components/ui/textarea";
import { SaveBar } from "./SaveBar.js";
import { SwitchField } from "./SettingsField.js";

interface RuleDraft {
  id: number;
  enabled: boolean;
  color: TextHighlightColor;
  terms: string;
}

interface Draft {
  base: TextHighlightSettings;
  enabled: boolean;
  rules: RuleDraft[];
}

function draftFrom(base: TextHighlightSettings): Draft {
  return {
    base,
    enabled: base.enabled,
    rules: base.rules.map((rule, id) => ({ ...rule, id, terms: rule.terms.join(", ") })),
  };
}

function changed({ base, enabled, rules }: Draft): boolean {
  return enabled !== base.enabled || rules.length !== base.rules.length || rules.some((rule, index) => {
    const saved = base.rules[index]!;
    return rule.enabled !== saved.enabled || rule.color !== saved.color || rule.terms !== saved.terms.join(", ");
  });
}

function matchesRequest(settings: TextHighlightSettings, request: UpdateTextHighlightsRequest) {
  return settings.enabled === request.enabled && JSON.stringify(settings.rules) === JSON.stringify(request.rules);
}

function validate(draft: Draft) {
  const request = {
    expectedRevision: draft.base.revision,
    enabled: draft.enabled,
    rules: draft.rules.map(({ enabled, color, terms }) => ({
      enabled, color, terms: terms.split(",").map(term => term.trim()).filter(Boolean),
    })),
  };
  const parsed = updateTextHighlightsRequestSchema.safeParse(request);
  const issue = parsed.error?.issues[0];
  const index = issue?.path[1];
  // Adding a blank rule should leave the other colors visible in the sample.
  const preview = parsed.data ?? updateTextHighlightsRequestSchema.safeParse({
    ...request,
    rules: request.rules.filter((_, i) => !parsed.error?.issues.some(error => error.path[1] === i)),
  }).data;
  return {
    request: parsed.data,
    matcher: preview && compileTextHighlights(preview),
    invalidRule: index,
    error: typeof index === "number" ? `Rule ${index + 1}. ${issue?.message}` : issue?.message,
  };
}

export function TextHighlightEditor({ store, highlightQuestions }: {
  readonly store: TextHighlightStore;
  readonly highlightQuestions: boolean;
}) {
  const { settings, error, saving: storeSaving } = useTextHighlights(store);
  const [draft, setDraft] = useState<Draft>();
  const [savedAt, setSavedAt] = useState<number>();
  const [submission, setSubmission] = useState<{ request: UpdateTextHighlightsRequest; pending: boolean }>();
  // The store publishes its confirmed revision before this editor clears the draft.
  const saving = storeSaving || submission?.pending === true;
  const nextId = useRef(MAX_TEXT_HIGHLIGHT_RULES);
  const hint = useId();
  const guard = useDirtyNavigationGuard(Boolean(draft));
  const current = useMemo(() => draft ?? (settings && draftFrom(settings)), [draft, settings]);
  const checked = useMemo(() => current && validate(current), [current]);
  function saved() {
    setDraft(undefined);
    setSubmission(undefined);
    setSavedAt(Date.now());
    // Resume a navigation requested during the save, unless the user canceled it.
    guard.discardAndContinue();
  }
  // A lost PUT response can be followed by the committed rules via a hint
  // or the recovery read. Compare the parsed rules, including their order.
  const recovered = !saving && submission && settings && settings.revision > submission.request.expectedRevision &&
    matchesRequest(settings, submission.request);
  useEffect(() => {
    if (!recovered || !draft || !settings) return;
    if (checked?.request && matchesRequest(settings, checked.request)) {
      saved();
    } else {
      // Keep edits made after the failed response on top of the recovered revision.
      setDraft({ ...draft, base: settings });
      setSubmission(undefined);
    }
  }, [recovered, settings, draft, checked]);
  const loadError = error && (
    <Callout role="alert" tone="danger"
      action={<Button variant="outline" size="sm" onClick={() => void store.refresh()}>Retry</Button>}>
      {error}
    </Callout>
  );
  if (!current || !checked) return loadError || <p className="settings-loading" role="status">Loading text highlights…</p>;

  const { enabled, rules } = current;
  const conflict = !saving && !recovered && settings && current.base.revision !== settings.revision;
  function edit(next?: Draft) {
    if (!next) setSubmission(undefined);
    setDraft(next && (submission || changed(next)) ? next : undefined);
  }
  const update = (index: number, patch: Partial<RuleDraft>) =>
    edit({ ...current, rules: rules.map((rule, i) => i === index ? { ...rule, ...patch } : rule) });
  const add = () => {
    const color = textHighlightColors.find(option => !rules.some(rule => rule.color === option)) ?? textHighlightColors[0];
    edit({ ...current, rules: [...rules, { id: nextId.current++, enabled: true, color, terms: "" }] });
  };
  const move = (index: number, offset: -1 | 1) => {
    const next = [...rules];
    next.splice(index + offset, 0, ...next.splice(index, 1));
    edit({ ...current, rules: next });
  };
  const save = async () => {
    const { request } = checked;
    if (!request || !draft || saving || conflict) return;
    setSubmission({ request, pending: true });
    try {
      await store.save(request);
      saved();
    } catch {
      setSubmission({ request, pending: false });
    }
  };

  return (
    <SwitchField id="setting-text-highlights" label="Text highlights" checked={enabled} disabled={saving}
      description="Color words and phrases in agent replies and summaries. Saved rules apply across your devices."
      onCheckedChange={value => edit({ ...current, enabled: value })}>
      {loadError}
      <HighlightPreview matcher={checked.matcher} highlightQuestions={highlightQuestions} />
      <div className="settings-highlight-heading">
        <h3>Highlight rules</h3>
        <Button variant="ghost" size="sm" onClick={add} disabled={saving || rules.length >= MAX_TEXT_HIGHLIGHT_RULES}>
          <Plus aria-hidden="true" />Add rule
        </Button>
      </div>
      <p className="settings-inline-status" id={hint}>
        Separate words or phrases with commas. Use * within a word, as in PAY-*. Earlier rules take priority.
      </p>
      {rules.map((rule, index) => (
        <div className="settings-highlight-rule" key={rule.id}>
          <div className="settings-highlight-color">
            <NativeSelect aria-label={`Color for rule ${index + 1}`} value={rule.color} disabled={saving}
              onChange={event => update(index, { color: event.currentTarget.value as TextHighlightColor })}>
              {textHighlightColors.map(color => (
                <option key={color} value={color}>{color.charAt(0).toUpperCase() + color.slice(1)}</option>
              ))}
            </NativeSelect>
            <span aria-hidden="true" style={{ backgroundColor: `var(--text-highlight-${rule.color})` }} />
          </div>
          <Input aria-label={`Terms for rule ${index + 1}`} aria-describedby={hint}
            aria-invalid={checked.invalidRule === index || undefined}
            placeholder="Words or phrases" value={rule.terms} disabled={saving} spellCheck={false}
            maxLength={MAX_TEXT_HIGHLIGHT_TERMS * (MAX_TEXT_HIGHLIGHT_TERM_LENGTH + 2)}
            autoFocus={rule.id >= MAX_TEXT_HIGHLIGHT_RULES}
            onChange={event => update(index, { terms: event.currentTarget.value })} />
          <Switch aria-label={`Enable rule ${index + 1}`} checked={rule.enabled} disabled={saving}
            onCheckedChange={value => update(index, { enabled: value })} />
          <div className="settings-highlight-actions">
            {rules.length > 1 && <>
              <Button variant="ghost" size="icon-sm" aria-label={`Move rule ${index + 1} up`} title="Move up"
                disabled={saving || index === 0} onClick={() => move(index, -1)}><ArrowUp aria-hidden="true" /></Button>
              <Button variant="ghost" size="icon-sm" aria-label={`Move rule ${index + 1} down`} title="Move down"
                disabled={saving || index === rules.length - 1} onClick={() => move(index, 1)}><ArrowDown aria-hidden="true" /></Button>
            </>}
            <Button variant="ghost" size="icon-sm" aria-label={`Remove rule ${index + 1}`} title="Remove rule"
              disabled={saving} onClick={() => edit({ ...current, rules: rules.filter(r => r.id !== rule.id) })}>
              <X aria-hidden="true" />
            </Button>
          </div>
        </div>
      ))}
      <SaveBar placement="pane" dirty={Boolean(draft)} saving={saving} savedAt={savedAt}
        saveLabel="Save highlights" saveDisabled={!checked.request || conflict}
        cancelLabel={conflict ? "Discard and reload" : "Cancel"}
        error={conflict ? "Highlights changed on another device. Copy any edits you want to keep before reloading." :
          checked.error ?? (submission && !saving && !recovered ? "Could not save text highlights. Your edits are still here." : undefined)}
        onCancel={() => edit()} onSave={() => void save()} />
      <DiscardChangesDialog open={Boolean(guard.pendingRoute)} confirmDisabled={saving}
        onOpenChange={open => { if (!open) guard.cancel(); }}
        title={saving ? "Saving text highlights…" : undefined}
        description={saving ? "You’ll leave this page when the save finishes." : "Your text highlight changes have not been saved."}
        discardLabel="Discard and leave" onDiscard={guard.discardAndContinue} />
    </SwitchField>
  );
}

const defaultSample = `The code review is complete. All tests passed on staging.

The rollout to production is blocked until the team resolves PAY-482.

Should I retest PAY-482 on staging?`;

function HighlightPreview({ matcher, highlightQuestions }: {
  readonly matcher?: TextHighlightMatcher;
  readonly highlightQuestions: boolean;
}) {
  const [sample, setSample] = useState(defaultSample);
  const [editing, setEditing] = useState(false);
  return (
    <div className="settings-highlight-preview" role="group" aria-label="Live preview">
      <div className="settings-highlight-heading">
        <span>Live preview</span>
        <Button variant="ghost" size="sm" aria-expanded={editing} onClick={() => setEditing(!editing)}>
          {editing ? "Done" : "Edit sample"}
        </Button>
      </div>
      <ProgressiveMarkdown streaming={false} highlightQuestions={highlightQuestions} textHighlights={matcher}>
        {sample}
      </ProgressiveMarkdown>
      {editing && <Textarea aria-label="Sample reply" autoFocus maxLength={2000} value={sample}
        onChange={event => setSample(event.currentTarget.value)} />}
    </div>
  );
}
