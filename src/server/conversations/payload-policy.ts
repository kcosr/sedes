import type {
  AllowedImageMime,
  BoundedDisplayText,
  BoundedText,
  BoundedToolResult,
  BoundedValue,
  MessageText,
  TruncationInfo,
} from "../../shared/protocol/payload.js";
import {
  MAXIMUM_BROWSER_ENTITY_BYTES,
  MAXIMUM_MESSAGE_TEXT_BYTES,
  PAYLOAD_LIMITS,
  serializedUtf8Bytes,
} from "../../shared/protocol/payload.js";

export interface PayloadLimits {
  readonly maximumDepth: number;
  readonly maximumObjectKeys: number;
  readonly maximumArrayEntries: number;
  readonly maximumStringBytes: number;
  readonly maximumDisplayTextBytes: number;
  readonly maximumArgumentBytes: number;
  readonly maximumResultBytes: number;
  readonly maximumImageBytes: number;
  readonly maximumNodes: number;
  readonly maximumStructuralBytes: number;
}

export const DEFAULT_PAYLOAD_LIMITS: PayloadLimits = {
  maximumDepth: 8,
  maximumObjectKeys: 80,
  maximumArrayEntries: 100,
  maximumStringBytes: 16_384,
  maximumDisplayTextBytes: 4_096,
  maximumArgumentBytes: 64 * 1_024,
  maximumResultBytes: 128 * 1_024,
  maximumImageBytes: 256 * 1_024,
  maximumNodes: 2_000,
  maximumStructuralBytes: 64 * 1_024,
};

export const MAX_LIVE_PROGRESS_BYTES = 8 * 1024;
export const MAXIMUM_BROWSER_ITEM_BYTES = MAXIMUM_BROWSER_ENTITY_BYTES;

/** A model can expand into several explicit effort choices. Keep the current
 * selection visible even when that expansion reaches the setting option limit. */
export function boundSettingOptions<T extends { readonly value: string }>(
  options: T[], selectedValue: string | null,
): T[] {
  const limit = 512;
  if (options.length <= limit) return options;
  const visible = options.slice(0, limit);
  const selected = options.findIndex(option => option.value === selectedValue);
  if (selected >= limit) visible[limit - 1] = options[selected]!;
  return visible;
}

/** Preserve authoritative chat text exactly within the message contract. */
export function preserveMessageText(value: string): MessageText {
  const result = { text: value };
  assertBoundedSerializedPayload(result, MAXIMUM_MESSAGE_TEXT_BYTES);
  return result;
}

const allowedImageMimes = new Set<AllowedImageMime>([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

// UTF-8 needs at least one byte per UTF-16 code unit. Skip the full count
// when the string is already known to exceed the limit.
function utf8BytesWithin(value: string, limit: number): number {
  return value.length > limit ? Infinity : utf8Bytes(value);
}

const ELLIPSIS = "…";
/** UTF-8 byte length of U+2026 HORIZONTAL ELLIPSIS. */
export const ELLIPSIS_BYTES = 3;

/** Lone (unpaired) surrogate: high not followed by low, or low not preceded by high. */
const LONE_SURROGATE_PATTERN =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

function isUtf8ContinuationByte(byte: number): boolean {
  return (byte & 0b1100_0000) === 0b1000_0000;
}

// Code-point walks retained for strings with lone surrogates: the byte-cut
// paths decode through TextDecoder, which replaces unpaired surrogates with
// U+FFFD, while the original walks preserve them. Malformed input is rare,
// so it pays the per-code-point cost and keeps byte-exact legacy output.
function truncateUtf8CodePointWalk(
  value: string,
  maximumBytes: number,
): { readonly text: string; readonly truncation?: TruncationInfo } {
  const codePoints: string[] = [];
  let retainedBytes = 0;
  let truncated = false;
  for (const codePoint of value) {
    const codePointBytes = utf8Bytes(codePoint);
    if (retainedBytes + codePointBytes > maximumBytes) {
      truncated = true;
      break;
    }
    codePoints.push(codePoint);
    retainedBytes += codePointBytes;
  }
  if (!truncated) {
    return { text: value };
  }
  while (
    codePoints.length > 0 &&
    retainedBytes + ELLIPSIS_BYTES > maximumBytes
  ) {
    retainedBytes -= utf8Bytes(codePoints.pop()!);
  }
  const text =
    codePoints.join("") + (maximumBytes >= ELLIPSIS_BYTES ? ELLIPSIS : "");
  return {
    text,
    truncation: {
      truncated: true,
      retainedBytes: utf8Bytes(text),
      reason: "byte_limit",
    },
  };
}

function textTailCodePointWalk(
  value: string,
  maximumBytes: number,
): BoundedText {
  const reversed: string[] = [];
  let retainedBytes = 0;
  let cursor = value.length;
  while (cursor > 0) {
    let start = cursor - 1;
    const codeUnit = value.charCodeAt(start);
    if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff && start > 0) {
      const previous = value.charCodeAt(start - 1);
      if (previous >= 0xd800 && previous <= 0xdbff) start -= 1;
    }
    const codePoint = value.slice(start, cursor);
    const bytes = utf8Bytes(codePoint);
    if (retainedBytes + bytes > maximumBytes) break;
    reversed.push(codePoint);
    retainedBytes += bytes;
    cursor = start;
  }
  if (cursor === 0) return { text: value };
  return {
    text: reversed.reverse().join(""),
    truncation: {
      truncated: true,
      retainedBytes,
      reason: "byte_limit",
    },
  };
}

interface ByteBudget {
  remainingBytes: number;
}

function boundString(
  value: string,
  maximumBytes: number,
  budget?: ByteBudget,
): BoundedText {
  const limit = budget
    ? Math.min(maximumBytes, budget.remainingBytes)
    : maximumBytes;
  if (limit <= 0) {
    return {
      text: "",
      truncation: {
        truncated: true,
        retainedBytes: 0,
        reason: "byte_limit",
      },
    };
  }
  // Most keys and values fit. Charge their exact size without allocating
  // encoded copies, and use the retained size when a preview was clipped.
  const bytes = utf8BytesWithin(value, limit);
  const result: BoundedText =
    bytes <= limit ? { text: value } : truncateUtf8(value, limit);
  if (budget) budget.remainingBytes -= result.truncation?.retainedBytes ?? bytes;
  return result;
}

function truncateUtf8(value: string, maximumBytes: number): BoundedText {
  if (LONE_SURROGATE_PATTERN.test(value)) {
    return truncateUtf8CodePointWalk(value, maximumBytes);
  }
  // encodeInto stops at a complete code point within the prefix budget.
  const bytes = new Uint8Array(Math.max(0, maximumBytes - ELLIPSIS_BYTES));
  const { written } = encoder.encodeInto(value, bytes);
  const prefix = decoder.decode(bytes.subarray(0, written));
  const text = prefix + (maximumBytes >= ELLIPSIS_BYTES ? ELLIPSIS : "");
  return {
    text,
    truncation: {
      truncated: true,
      retainedBytes: utf8Bytes(text),
      reason: "byte_limit",
    },
  };
}

export function boundDisplayText(
  value: unknown,
  limits: PayloadLimits = DEFAULT_PAYLOAD_LIMITS,
): BoundedDisplayText {
  return boundString(
    typeof value === "string" ? value : "",
    limits.maximumDisplayTextBytes,
  );
}

export function boundText(
  value: unknown,
  maximumBytes = DEFAULT_PAYLOAD_LIMITS.maximumStringBytes,
): BoundedText {
  return boundString(typeof value === "string" ? value : "", maximumBytes);
}

export function boundTextTail(
  value: unknown,
  maximumBytes = DEFAULT_PAYLOAD_LIMITS.maximumStringBytes,
): BoundedText {
  if (typeof value !== "string") return { text: "" };
  if (maximumBytes <= 0) {
    return {
      text: "",
      truncation: {
        truncated: true,
        retainedBytes: 0,
        reason: "byte_limit",
      },
    };
  }
  if (utf8BytesWithin(value, maximumBytes) <= maximumBytes) return { text: value };
  if (LONE_SURROGATE_PATTERN.test(value)) {
    return textTailCodePointWalk(value, maximumBytes);
  }
  // If the window starts mid-pair, the low surrogate costs three bytes
  // before the remaining units, so the cut always discards it.
  const bytes = encoder.encode(value.slice(-maximumBytes));
  let start = bytes.byteLength - maximumBytes;
  while (start < bytes.byteLength && isUtf8ContinuationByte(bytes[start]!)) {
    start += 1;
  }
  const text = decoder.decode(bytes.subarray(start));
  return {
    text,
    truncation: {
      truncated: true,
      retainedBytes: bytes.byteLength - start,
      reason: "byte_limit",
    },
  };
}

function normalizedSensitiveKey(key: string): string {
  return key.toLocaleLowerCase("en-US").replace(/[^a-z0-9]/g, "");
}

function sensitiveKey(key: string): boolean {
  const normalized = normalizedSensitiveKey(key);
  return (
    normalized === "authorization" ||
    normalized === "cookie" ||
    normalized.includes("password") ||
    normalized.includes("secret") ||
    normalized.includes("token") ||
    normalized.includes("apikey") ||
    normalized.includes("privatekey")
  );
}

function isBinary(value: unknown): boolean {
  return (
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    (typeof Buffer !== "undefined" && Buffer.isBuffer(value))
  );
}

interface BoundContext extends ByteBudget {
  readonly limits: PayloadLimits;
  readonly seen: WeakSet<object>;
  readonly initialBytes: number;
  remainingNodes: number;
  remainingStructuralBytes: number;
}

function boundValueAt(
  value: unknown,
  context: BoundContext,
  depth: number,
): BoundedValue {
  if (
    context.remainingNodes <= 0 ||
    context.remainingStructuralBytes < 4
  ) {
    if (Array.isArray(value)) {
      return {
        kind: "array",
        values: [],
        truncation: {
          truncated: true,
          retainedBytes: 0,
          reason: "entry_limit",
        },
      };
    }
    if (typeof value === "object" && value !== null) {
      return {
        kind: "object",
        entries: [],
        truncation: {
          truncated: true,
          retainedBytes: 0,
          reason: "entry_limit",
        },
      };
    }
    return { kind: "omitted", reason: "unsupported" };
  }
  context.remainingNodes -= 1;
  context.remainingStructuralBytes -= 4;
  if (value === null) {
    context.remainingBytes = Math.max(0, context.remainingBytes - 4);
    return null;
  }
  if (typeof value === "boolean") {
    context.remainingBytes = Math.max(0, context.remainingBytes - 5);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return { kind: "omitted", reason: "unsupported" };
    }
    context.remainingBytes = Math.max(
      0,
      context.remainingBytes - String(value).length,
    );
    return value;
  }
  if (typeof value === "string") {
    return boundString(value, context.limits.maximumStringBytes, context);
  }
  if (
    typeof value === "undefined" ||
    typeof value === "function" ||
    typeof value === "symbol" ||
    typeof value === "bigint"
  ) {
    return { kind: "omitted", reason: "unsupported" };
  }
  if (isBinary(value)) {
    return { kind: "omitted", reason: "binary" };
  }
  if (typeof value !== "object") {
    return { kind: "omitted", reason: "unsupported" };
  }
  if (context.seen.has(value)) {
    return { kind: "omitted", reason: "cycle" };
  }
  if (depth >= context.limits.maximumDepth) {
    return {
      ...(Array.isArray(value)
        ? { kind: "array" as const, values: [] }
        : { kind: "object" as const, entries: [] }),
      truncation: {
        truncated: true,
        retainedBytes: 0,
        reason: "depth_limit",
      },
    };
  }

  context.seen.add(value);
  {
    if (Array.isArray(value)) {
      const maximum = Math.min(
        value.length,
        context.limits.maximumArrayEntries,
      );
      const values: BoundedValue[] = [];
      for (let index = 0; index < maximum; index += 1) {
        if (
          context.remainingBytes <= 0 ||
          context.remainingNodes <= 0 ||
          context.remainingStructuralBytes <= 0
        ) {
          break;
        }
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        values.push(
          descriptor && "value" in descriptor
            ? boundValueAt(descriptor.value, context, depth + 1)
            : { kind: "omitted", reason: "unsupported" },
        );
      }
      const truncated = values.length < value.length;
      return {
        kind: "array",
        values,
        ...(truncated
          ? {
              truncation: {
                truncated: true as const,
                retainedBytes: Math.max(
                  0,
                  context.initialBytes - context.remainingBytes,
                ),
                reason:
                  context.remainingBytes <= 0
                    ? ("byte_limit" as const)
                    : ("entry_limit" as const),
              },
            }
          : {}),
      };
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return { kind: "omitted", reason: "unsupported" };
    }
    const keys = Object.keys(value);
    const entries: Array<{
      readonly key: BoundedDisplayText;
      readonly value: BoundedValue;
    }> = [];
    const maximum = Math.min(keys.length, context.limits.maximumObjectKeys);
    for (let index = 0; index < maximum; index += 1) {
      if (
        context.remainingBytes <= 0 ||
        context.remainingNodes <= 0 ||
        context.remainingStructuralBytes <= 0
      ) {
        break;
      }
      const key = keys[index]!;
      if (normalizedSensitiveKey(key) === "fulloutputpath") {
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      const boundedKey = boundString(
        key,
        context.limits.maximumDisplayTextBytes,
        context,
      );
      entries.push({
        key: boundedKey,
        value: sensitiveKey(key)
          ? { kind: "redacted", reason: "sensitive_key" }
          : descriptor && "value" in descriptor
            ? boundValueAt(descriptor.value, context, depth + 1)
            : { kind: "omitted", reason: "unsupported" },
      });
    }
    const truncated = entries.length < keys.length;
    return {
      kind: "object",
      entries,
      ...(truncated
        ? {
            truncation: {
              truncated: true as const,
              retainedBytes: Math.max(
                0,
                context.initialBytes - context.remainingBytes,
              ),
              reason:
                context.remainingBytes <= 0
                  ? ("byte_limit" as const)
                  : ("entry_limit" as const),
            },
          }
        : {}),
    };
  }
}

export function boundValue(
  value: unknown,
  options: {
    readonly limits?: PayloadLimits;
    readonly maximumBytes?: number;
  } = {},
): BoundedValue {
  const limits = options.limits ?? DEFAULT_PAYLOAD_LIMITS;
  const maximumBytes = options.maximumBytes ?? limits.maximumArgumentBytes;
  return boundValueAt(
    value,
    {
      limits,
      initialBytes: maximumBytes,
      remainingBytes: maximumBytes,
      seen: new WeakSet(),
      remainingNodes: limits.maximumNodes,
      remainingStructuralBytes: limits.maximumStructuralBytes,
    },
    0,
  );
}

function ownData(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

function imageMime(value: unknown): AllowedImageMime | undefined {
  return typeof value === "string" &&
    allowedImageMimes.has(value as AllowedImageMime)
    ? (value as AllowedImageMime)
    : undefined;
}

function decodedBase64Bytes(
  value: string,
): number | undefined {
  if (
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(value)
  ) {
    return undefined;
  }
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

export function boundToolResult(
  result: unknown,
  isError: boolean,
  limits: PayloadLimits = DEFAULT_PAYLOAD_LIMITS,
): BoundedToolResult {
  const contentValue =
    typeof result === "object" && result !== null
      ? ownData(result, "content")
      : undefined;
  const details =
    typeof result === "object" && result !== null
      ? ownData(result, "details")
      : undefined;
  const source = Array.isArray(contentValue)
    ? contentValue
    : typeof result === "string"
      ? [{ type: "text", text: result }]
      : [];
  const budget = { remainingBytes: limits.maximumResultBytes };
  const content: BoundedToolResult["content"][number][] = [];
  const maximumParts = Math.min(
    source.length,
    limits.maximumArrayEntries,
    PAYLOAD_LIMITS.toolResultParts,
  );
  let omittedNonDataPart = false;
  for (let index = 0; index < maximumParts; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(source, String(index));
    if (!descriptor || !("value" in descriptor)) {
      omittedNonDataPart = true;
      continue;
    }
    const part = descriptor.value;
    if (budget.remainingBytes <= 0) {
      break;
    }
    if (typeof part !== "object" || part === null) continue;
    const type = ownData(part, "type");
    if (type === "text") {
      const text = ownData(part, "text");
      if (typeof text !== "string") {
        continue;
      }
      const value = boundString(text, limits.maximumStringBytes, budget);
      content.push({ kind: "text", value });
      continue;
    }
    if (type === "image") {
      const mime = imageMime(
        ownData(part, "mimeType") ?? ownData(part, "mime_type"),
      );
      const data = ownData(part, "data");
      const maximumEncodedCharacters =
        Math.ceil(limits.maximumImageBytes / 3) * 4;
      // Valid base64 is ASCII, so its character count is also its UTF-8 size.
      const encodedBytes = typeof data === "string" ? data.length : 0;
      if (encodedBytes > maximumEncodedCharacters) {
        content.push({
          kind: "image_omitted",
          ...(mime ? { mimeType: mime } : {}),
          reason: mime ? "byte_limit" : "unsupported_mime",
        });
        continue;
      }
      const decoded =
        typeof data === "string"
          ? decodedBase64Bytes(data)
          : undefined;
      if (!mime) {
        content.push({ kind: "image_omitted", reason: "unsupported_mime" });
      } else if (decoded === undefined) {
        content.push({
          kind: "image_omitted",
          mimeType: mime,
          reason: "invalid_data",
        });
      } else if (
        decoded > limits.maximumImageBytes ||
        encodedBytes > budget.remainingBytes
      ) {
        content.push({
          kind: "image_omitted",
          mimeType: mime,
          reason: "byte_limit",
        });
      } else {
        budget.remainingBytes -= encodedBytes;
        content.push({
          kind: "image_inline",
          dataBase64: data as string,
          mimeType: mime,
          decodedBytes: decoded,
        });
      }
    }
  }
  const sourceTruncated =
    omittedNonDataPart ||
    maximumParts < source.length ||
    content.length < maximumParts;
  return {
    content,
    ...(details === undefined
      ? {}
      : {
          details: boundValue(details, {
            limits,
            maximumBytes: Math.max(0, budget.remainingBytes),
          }),
        }),
    isError,
    ...(sourceTruncated
      ? {
          truncation: {
            truncated: true,
            retainedBytes: limits.maximumResultBytes - budget.remainingBytes,
            reason:
              budget.remainingBytes <= 0 ? "byte_limit" : "entry_limit",
          },
        }
      : {}),
  };
}

export function countUnifiedDiff(diff: string): {
  readonly additions: number;
  readonly deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      additions += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      deletions += 1;
    }
  }
  return { additions, deletions };
}

export function assertBoundedSerializedPayload(
  value: unknown,
  maximumBytes = MAXIMUM_BROWSER_ITEM_BYTES,
): void {
  if (serializedUtf8Bytes(value) > maximumBytes) {
    throw new Error("normalized_payload_exceeds_serialized_byte_limit");
  }
}
