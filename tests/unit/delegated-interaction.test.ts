import { describe, expect, it } from "vitest";
import { safeDelegationText } from "../../src/server/backends/delegated-interaction.js";

describe("Delegated request disclosure", () => {
  it.each([
    "Which tokenizer should the tests use?",
    "cookie auth or bearer token auth?",
    "Use bearer token authentication.",
    "token_limit",
    "token_limit=4096",
    "Compare the truncated diff against main.",
    "rg -n cookie src/tokenizer.ts",
    "Should password validation be case-sensitive?",
  ])("allows technical discussion (%#)", text => {
    expect(safeDelegationText(text)).toBe(true);
  });

  it.each([
    "AWS_SECRET_ACCESS_KEY=test",
    "https://service.example/?token=test",
    "https://someone:password@service.example/",
    "curl -H 'Authorization: Basic abcdef'",
    "Bearer abcdef0123",
    "Cookie: session=value",
    "echo $MY_API_KEY",
    "echo ${GH_TOKEN}",
    "printenv DATABASE_PASSWORD",
    "process.env.SECRET",
    "os.getenv('API_KEY')",
    "run --password abc",
    '{"apiKey":"abc"}',
    "ghp_exampleforatestonly",
    "Access token?",
    "Paste your API key here.",
    "Enter a password for this server.",
    "What is your passphrase?",
    "Provide the temporary credential",
    "echo [omitted]",
    "echo [truncated]",
    "echo <REDACTED>",
    "echo \u202eabc",
    "echo \u0000",
  ])("rejects credentials, missing context and obscured text (%#)", text => {
    expect(safeDelegationText(text)).toBe(false);
  });
});
