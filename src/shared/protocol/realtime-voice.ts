import { z } from "zod";

export const realtimeVoiceCallPhaseSchema = z.enum(["connecting", "active", "ending"]);
export const realtimeVoiceCallOwnerSchema = z.strictObject({
  phase: realtimeVoiceCallPhaseSchema,
  standby: z.boolean(),
  deviceName: z.string().min(1).max(256),
});
export const realtimeVoiceStatusSchema = z.strictObject({
  available: z.boolean(),
  call: realtimeVoiceCallOwnerSchema.extend({ ownedByClient: z.boolean() }).nullable(),
});
export type RealtimeVoiceStatus = z.infer<typeof realtimeVoiceStatusSchema>;

export const realtimeVoiceTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("thread"), threadId: z.uuid() }),
  z.strictObject({ kind: z.literal("responses") }),
]);
export type RealtimeVoiceTarget = z.infer<typeof realtimeVoiceTargetSchema>;

const sdpSchema = z.string().min(1).max(96 * 1024);
export const realtimeVoiceStartRequestSchema = z.strictObject({
  callId: z.uuid(),
  target: realtimeVoiceTargetSchema,
  offerSdp: sdpSchema,
});
export const realtimeVoiceCallParametersSchema = realtimeVoiceStartRequestSchema.pick({ callId: true });
const realtimeVoiceLeaseSchema = z.strictObject({
  leaseMilliseconds: z.number().int().positive().max(60_000),
});
export const realtimeVoiceStartResponseSchema = realtimeVoiceLeaseSchema.extend({ answerSdp: sdpSchema });
export const realtimeVoiceHeartbeatSchema = z.strictObject({ mediaConnected: z.boolean() });
// Present only on a call with an accepted Android video section. A pause can
// begin and end between heartbeats, so readiness alone cannot authorize a share.
export const realtimeVoiceHeartbeatResponseSchema = realtimeVoiceLeaseSchema.extend({
  standby: z.boolean(),
  camera: z.strictObject({
    ready: z.boolean(),
    pauseRevision: z.number().int().nonnegative(),
  }).optional(),
});
export type RealtimeVoiceHeartbeatResponse = z.infer<typeof realtimeVoiceHeartbeatResponseSchema>;
export const realtimeVoiceCameraChangeSchema = z.strictObject({
  revision: z.number().int().positive(),
  pauseRevision: z.number().int().nonnegative(),
  sharing: z.boolean(),
});
export type RealtimeVoiceCameraChange = z.infer<typeof realtimeVoiceCameraChangeSchema>;
const realtimeVoiceEndReasonSchema = z.enum(["inactivity", "responses_unavailable"]);
export type RealtimeVoiceEndReason = z.infer<typeof realtimeVoiceEndReasonSchema>;
export const realtimeVoiceEndResponseSchema = z.strictObject({ reason: realtimeVoiceEndReasonSchema.nullable() });
export type RealtimeVoiceEndResponse = z.infer<typeof realtimeVoiceEndResponseSchema>;
