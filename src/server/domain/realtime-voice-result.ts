import type { Tiktoken } from "tiktoken";

const MAX_COMMENTARY_TOKENS = 500;
let commentaryEncoding: Promise<Tiktoken> | undefined;

function getCommentaryEncoding(): Promise<Tiktoken> {
  return commentaryEncoding ??= import("tiktoken").then(({ get_encoding }) => get_encoding("o200k_base"));
}

export async function fitsRealtimeCommentary(text: string): Promise<boolean> {
  return Buffer.byteLength(text, "utf8") <= MAX_COMMENTARY_TOKENS ||
    (await getCommentaryEncoding()).encode_ordinary(text).length <= MAX_COMMENTARY_TOKENS;
}

export async function boundedRealtimeReply(text: string): Promise<string> {
  // Ordinary BPE tokens occupy at least one UTF-8 byte, so short replies
  // already fit. Only load the tokenizer when the fast check is inconclusive.
  if (Buffer.byteLength(text, "utf8") <= MAX_COMMENTARY_TOKENS) return text;
  const encoding = await getCommentaryEncoding();
  const tokens = encoding.encode_ordinary(text);
  if (tokens.length <= MAX_COMMENTARY_TOKENS) return text;
  for (let count = MAX_COMMENTARY_TOKENS; count > 0; count--) {
    // Streaming decode drops an incomplete final character. Slice the original
    // text and recount since tokenization at the new boundary can change.
    const decoded = new TextDecoder("utf-8", { ignoreBOM: true })
      .decode(encoding.decode(tokens.subarray(0, count)), { stream: true });
    const prefix = text.slice(0, decoded.length);
    if (encoding.encode_ordinary(prefix).length <= MAX_COMMENTARY_TOKENS) return prefix;
  }
  return "";
}
