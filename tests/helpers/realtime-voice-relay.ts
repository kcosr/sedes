/** The Live sideband wraps Responses events and strips output from lifecycle snapshots. */
export function relayEvents(id: string, offsetMs: number, message: string) {
  const responseId = `resp_${id}`;
  const callId = `call_${id}`;
  const wrap = (event: Record<string, unknown>) => ({ type: "response.event", delegation_id: id, event });
  const lifecycle = (type: string, status: string, response = responseId) =>
    wrap({ type, response: { id: response, status, output: [] } });
  const start = { type: "session.delegation.created", offset_ms: offsetMs,
    delegation: { type: "delegation", id, target: "responses", response_id: responseId } };
  const created = lifecycle("response.created", "in_progress");
  const propose = (overrides: Record<string, unknown> = {}) => wrap({
    type: "response.output_item.done", output_index: 0,
    item: { type: "function_call", status: "completed", id: `fc_${id}`, call_id: callId,
      name: "send_to_thread", arguments: JSON.stringify({ message }), ...overrides },
  });
  const completed = lifecycle("response.completed", "completed");
  return { start, created, propose, completed, lifecycle, wrap, all: [start, created, propose(), completed] };
}
