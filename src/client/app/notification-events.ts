import type { NotificationEventKind } from "../../shared/protocol/notification.js";

export const notificationEventOptions: ReadonlyArray<{
  value: NotificationEventKind;
  label: string;
  description: string;
}> = [
  { value: "turn.progress", label: "Turn progress", description: "A completed live progress update while the agent works." },
  { value: "turn.partial", label: "Partial", description: "An answer from the agent while its work continues." },
  {
    value: "turn.completed",
    label: "Turn completed",
    description: "An agent finishes a turn successfully.",
  },
  { value: "turn.summary_published", label: "Summary published", description: "The recipient publishes a summary or selects the original reply for an automatically routed turn." },
  {
    value: "turn.failed",
    label: "Turn failed",
    description: "An agent turn ends with a failure.",
  },
  {
    value: "turn.interrupted",
    label: "Turn interrupted",
    description: "An agent turn is stopped.",
  },
  {
    value: "thread.woke",
    label: "Snooze wake",
    description:
      "A snoozed thread reaches its reminder deadline. Completion wakes use the selected turn event.",
  },
  {
    value: "automation.started",
    label: "Automation started",
    description:
      "An automation's agent run is accepted after its pre-check passes.",
  },
  {
    value: "automation.failed",
    label: "Automation failed before starting",
    description: "An automation fails before its agent run is accepted.",
  },
  {
    value: "approval.requested",
    label: "Approval requested",
    description:
      "An agent or application action needs approval or confirmation.",
  },
  {
    value: "input.requested",
    label: "Input requested",
    description: "An agent needs a blocking answer or other input.",
  },
  {
    value: "question.requested",
    label: "Nonblocking questions",
    description: "An agent asks questions while continuing its work.",
  },
];
const eventLabels = new Map(notificationEventOptions.map(event => [event.value, event.label]));

export function notificationEventLabel(event: NotificationEventKind): string {
  return eventLabels.get(event)!;
}
