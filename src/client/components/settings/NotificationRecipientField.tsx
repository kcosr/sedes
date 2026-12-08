import { isAvailableThreadDestination } from "../../app/thread-destination.js";
import { initialThreadDeliveryPreference } from "../../../shared/protocol/conversation.js";
import { useState } from "react";
import type { NormalizedApplicationThreadSummary } from "../../../shared/protocol/application.js";
import { useApplicationStore, type ApplicationClientStore } from "../../stores/ApplicationClientStore.js";
import { useTurnPresentationSettings } from "../thread/turn-presentation-settings.js";
import { ThreadPicker } from "../ThreadPicker.js";
import { Button } from "../ui/button.js";
import { SettingsActionRow } from "./SettingsField.js";

export function NotificationRecipientField({ applicationStore, selectedId, disabled, onChange }: {
  applicationStore: ApplicationClientStore; selectedId: string | null; disabled: boolean; onChange: (id: string | null) => void;
}) {
  const { snapshot } = useApplicationStore(applicationStore);
  const [open, setOpen] = useState(false);
  const savedRecipient = useTurnPresentationSettings()?.recipient;
  const listed = snapshot?.threads.find(thread => thread.id === selectedId);
  const current = listed ?? (savedRecipient?.id === selectedId ? savedRecipient : undefined);
  const location = (thread: NormalizedApplicationThreadSummary) => {
    const workspace = snapshot?.workspaces.find(w => w.id === thread.workspaceId);
    const project = snapshot?.projects.find(p => p.id === workspace?.projectId)?.name;
    const environment = snapshot?.environments.find(e => e.id === workspace?.environmentId)?.label.text;
    return [project, environment, (thread.deliveryPreference ?? initialThreadDeliveryPreference).mode === "steer" ? "Steer" : "Queue"].filter(Boolean).join(" · ");
  };
  const available = current && isAvailableThreadDestination(current);
  const title = current?.title.text || (selectedId ? "Unavailable thread" : "Choose thread");
  const threads = snapshot?.threads ?? [];
  return <>
    <SettingsActionRow title="Recipient thread" description={current ? location(current) : "Receives the events you select and turns sent manually from the footer."}
      actions={<><Button variant="outline" disabled={disabled} onClick={() => setOpen(true)}>{title}{current && !available ? " (unavailable)" : ""}</Button>
        {selectedId && <Button variant="ghost" disabled={disabled} onClick={() => onChange(null)}>Clear recipient</Button>}</>} />
    <ThreadPicker threads={current && !listed ? [current, ...threads] : threads} describeThread={location}
      selectedThreadId={selectedId} open={open} onOpenChange={setOpen} onSelect={thread => onChange(thread.id)}
      title="Recipient thread" description="Selected events and excerpts are sent to this thread in its project and environment." />
  </>;
}
