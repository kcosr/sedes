import { readFile } from "node:fs/promises";
import path from "node:path";

/** Keep the credential outside the launch environment inherited by local tools. */
export async function loadRealtimeVoiceKey(environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  const filename = environment.SEDES_OPENAI_LIVE_API_KEY_FILE;
  if (filename === undefined) return undefined;
  if (!path.isAbsolute(filename)) throw new Error("SEDES_OPENAI_LIVE_API_KEY_FILE must be an absolute path.");
  const key = (await readFile(filename, "utf8")).trim();
  if (!/^[!-~]{1,4096}$/u.test(key)) throw new Error("The GPT-Live key file must contain one OpenAI API key.");
  return key;
}
