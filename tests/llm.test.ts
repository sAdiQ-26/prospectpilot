import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_MODEL, ICP_SYSTEM_PROMPT, LlmParseError, createClaudeExtractor } from "@/lib/icp/llm";

function fakeClient(result: unknown, reject = false) {
  const parse = reject ? vi.fn().mockRejectedValue(result) : vi.fn().mockResolvedValue(result);
  return { client: { beta: { messages: { parse } } } as unknown as Anthropic, parse };
}

describe("createClaudeExtractor", () => {
  it("sends the ICP as delimited data with the system prompt, low effort and refusal fallbacks", async () => {
    const parsed = { jobTitles: ["CTO"] };
    const { client, parse } = fakeClient({ stop_reason: "end_turn", parsed_output: parsed });
    const extract = createClaudeExtractor({ client, model: "claude-opus-5-5" });

    await expect(extract("CTOs in Berlin")).resolves.toEqual(parsed);

    const params = parse.mock.calls[0][0];
    expect(params.model).toBe("claude-opus-5-5");
    expect(params.system).toBe(ICP_SYSTEM_PROMPT);
    expect(params.messages[0].content).toBe("<icp>\nCTOs in Berlin\n</icp>");
    expect(params.output_config.effort).toBe("low");
    expect(params.output_config.format).toBeDefined();
    expect(params.fallbacks).toBe("default");
    expect(params.betas).toContain("server-side-fallback-2026-07-01");
  });

  it("omits fallbacks for models that do not support them", async () => {
    const { client, parse } = fakeClient({ stop_reason: "end_turn", parsed_output: {} });
    await createClaudeExtractor({ client, model: "claude-haiku-4-5" })("x");
    expect(parse.mock.calls[0][0].fallbacks).toBeUndefined();
  });

  it.each([
    [{ stop_reason: "refusal", parsed_output: null }, "refusal"],
    [{ stop_reason: "max_tokens", parsed_output: null }, "truncated"],
    [{ stop_reason: "end_turn", parsed_output: null }, "invalid_output"],
  ])("maps %o to a typed LlmParseError", async (response, kind) => {
    const { client } = fakeClient(response);
    const err = (await createClaudeExtractor({ client, model: "m" })("x").catch((e: unknown) => e)) as LlmParseError;
    expect(err).toBeInstanceOf(LlmParseError);
    expect(err.kind).toBe(kind);
  });

  it("wraps non-API exceptions (e.g. output parse failures) as invalid_output", async () => {
    const { client } = fakeClient(new SyntaxError("Unexpected token"), true);
    const err = (await createClaudeExtractor({ client, model: "m" })("x").catch((e: unknown) => e)) as LlmParseError;
    expect(err).toBeInstanceOf(LlmParseError);
    expect(err.kind).toBe("invalid_output");
  });
});

describe("model and timeout configuration", () => {
  it("uses the default model when ANTHROPIC_MODEL is blank (as in a copied .env.example)", async () => {
    const { client, parse } = fakeClient({ stop_reason: "end_turn", parsed_output: {} });
    await createClaudeExtractor({ client, env: { ANTHROPIC_MODEL: "" } })("x");
    await createClaudeExtractor({ client, env: { ANTHROPIC_MODEL: "   " } })("x");
    expect(parse.mock.calls[0][0].model).toBe(DEFAULT_MODEL);
    expect(parse.mock.calls[1][0].model).toBe(DEFAULT_MODEL);
  });

  it("uses a configured model and passes the timeout and cancellation signal", async () => {
    const { client, parse } = fakeClient({ stop_reason: "end_turn", parsed_output: {} });
    const controller = new AbortController();
    await createClaudeExtractor({ client, env: { ANTHROPIC_MODEL: "claude-sonnet-5-5", LLM_TIMEOUT_MS: "9000" } })("x", {
      signal: controller.signal,
    });
    expect(parse.mock.calls[0][0].model).toBe("claude-sonnet-5-5");
    expect(parse.mock.calls[0][1]).toEqual({ signal: controller.signal, timeout: 9000 });
  });

  it("maps SDK timeouts and aborts to a timeout error", async () => {
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    const { client } = fakeClient(new Anthropic.APIConnectionTimeoutError(), true);
    const err = (await createClaudeExtractor({ client, model: "m" })("x").catch((e: unknown) => e)) as LlmParseError;
    expect(err.kind).toBe("timeout");
  });
});

describe("PROMPTS.md", () => {
  it("contains the exact runtime system prompt", async () => {
    const { readFileSync } = await import("node:fs");
    expect(readFileSync("PROMPTS.md", "utf8")).toContain(ICP_SYSTEM_PROMPT);
  });
});
