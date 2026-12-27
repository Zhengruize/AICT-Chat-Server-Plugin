import test from "node:test";
import assert from "node:assert/strict";
import { anthropicAdapter, buildAnthropicMessages } from "../src/upstream/anthropic.ts";
import { buildOpenAiMessages } from "../src/upstream/openaiChat.ts";
import { buildResponsesInput } from "../src/upstream/openaiResponses.ts";
import type { NormalizedMessage, RelayEvent } from "../src/types.ts";
import { makeTestConfig } from "./helpers.ts";

function collectEvents<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  return (async () => {
    const out: T[] = [];
    for await (const ev of gen) out.push(ev);
    return out;
  })();
}

test("Anthropic 消息转换：tool_use / tool_result", () => {
  const messages: NormalizedMessage[] = [
    {
      id: "u1",
      role: "user",
      content: "你好",
      reasoning: "",
      processText: "",
      toolCalls: [],
      toolRuns: [],
    },
    {
      id: "a1",
      role: "assistant",
      content: "",
      reasoning: "",
      processText: "先查一下",
      toolCalls: [{ id: "call_1", name: "websearch", arguments: '{"query":"x"}' }],
      toolRuns: [
        {
          id: "call_1",
          name: "websearch",
          arguments: '{"query":"x"}',
          status: "done",
          resultText: "结果",
          error: null,
        },
      ],
    },
    {
      id: "u2",
      role: "user",
      content: "继续",
      reasoning: "",
      processText: "",
      toolCalls: [],
      toolRuns: [],
    },
  ];
  const converted = buildAnthropicMessages(messages);
  assert.equal(converted[0].role, "user");
  assert.equal(converted[1].role, "assistant");
  const assistantBlocks = converted[1].content;
  assert.ok(assistantBlocks.some((b) => b.type === "text"));
  const toolUse = assistantBlocks.find((b) => b.type === "tool_use");
  assert.ok(toolUse);
  assert.equal(toolUse?.name, "websearch");
  // tool_result 应跟在 assistant 之后、与真正的 user 消息合并为同一 user 角色
  const toolResultMsg = converted.find((m) => m.content.some((b) => b.type === "tool_result"));
  assert.ok(toolResultMsg);
  assert.equal(toolResultMsg?.role, "user");
  assert.equal(converted[converted.length - 1].role, "user");
});

test("OpenAI 转换：assistant tool_calls 后紧跟 tool 结果", () => {
  const messages: NormalizedMessage[] = [
    { id: "u1", role: "user", content: "hi", reasoning: "", processText: "", toolCalls: [], toolRuns: [] },
    {
      id: "a1",
      role: "assistant",
      content: "",
      reasoning: "",
      processText: "",
      toolCalls: [{ id: "call_1", name: "websearch", arguments: '{"q":"x"}' }],
      toolRuns: [
        { id: "call_1", name: "websearch", arguments: '{"q":"x"}', status: "done", resultText: "OK", error: null },
      ],
    },
  ];
  const converted = buildOpenAiMessages("SYS", messages);
  assert.equal(converted[0].role, "system");
  const assistant = converted.find((m) => m.role === "assistant");
  assert.ok(Array.isArray(assistant?.tool_calls));
  const tool = converted.find((m) => m.role === "tool");
  assert.equal(tool?.tool_call_id, "call_1");
  assert.equal(tool?.content, "OK");
});

test("Responses 转换：function_call / function_call_output", () => {
  const messages: NormalizedMessage[] = [
    { id: "u1", role: "user", content: "hi", reasoning: "", processText: "", toolCalls: [], toolRuns: [] },
    {
      id: "a1",
      role: "assistant",
      content: "",
      reasoning: "",
      processText: "",
      toolCalls: [{ id: "call_1", name: "websearch", arguments: '{"q":"x"}' }],
      toolRuns: [
        { id: "call_1", name: "websearch", arguments: '{"q":"x"}', status: "done", resultText: "OK", error: null },
      ],
    },
  ];
  const items = buildResponsesInput(messages);
  assert.ok(items.some((i) => i.type === "function_call" && i.call_id === "call_1"));
  assert.ok(items.some((i) => i.type === "function_call_output" && i.output === "OK"));
});

test("Anthropic 流式解析：text / thinking / tool_use / usage / stop", async () => {
  let capturedUrl = "";
  let capturedBody: Record<string, unknown> = {};
  let capturedHeaders: Headers | null = null;
  const anthropicSse = [
    `event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":0,"cache_read_input_tokens":2}}}`,
    `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`,
    `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"答"}}`,
    `event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"thinking","thinking":""}}`,
    `event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"thinking_delta","thinking":"思考"}}`,
    `event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tu1","name":"draft"}}`,
    `event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"content\\":\\"草"}}`,
    `event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"稿\\"}"}}`,
    `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}`,
    `event: message_stop\ndata: {"type":"message_stop"}`,
  ];
  const encoder = new TextEncoder();
  const fetchImpl: typeof fetch = async (url, init) => {
    capturedUrl = String(url);
    capturedHeaders = new Headers(init?.headers);
    capturedBody = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(anthropicSse.join("\n\n") + "\n\n"));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  };
  const config = makeTestConfig();
  const { model } = (() => {
    const entry = config.models.claude;
    if (!entry || "alias" in entry) throw new Error("missing claude model");
    return { model: entry };
  })();

  const events = await collectEvents(
    anthropicAdapter.stream(
      {
        model,
        modelAlias: "claude",
        systemPrompt: "系统",
        messages: [{ id: "u1", role: "user", content: "你好", reasoning: "", processText: "", toolCalls: [], toolRuns: [] }],
        tools: [{ name: "draft", description: "草稿", parameters: { type: "object", properties: {} } }],
      },
      fetchImpl,
    ),
  );
  assert.equal(capturedUrl, "https://anthropic.mock/v1/messages");
  assert.equal(capturedHeaders?.get("x-api-key"), "anthropic-secret");
  assert.equal(capturedHeaders?.get("anthropic-version"), "2023-06-01");
  assert.equal(capturedBody.model, "claude-test");
  assert.equal(capturedBody.max_tokens, 2048);
  assert.equal(capturedBody.system, "系统");
  assert.ok(Array.isArray(capturedBody.tools));

  const text = events.filter((e): e is Extract<RelayEvent, { type: "text" }> => e.type === "text").map((e) => e.delta).join("");
  const reasoning = events.filter((e): e is Extract<RelayEvent, { type: "reasoning" }> => e.type === "reasoning").map((e) => e.delta).join("");
  assert.equal(text, "答");
  assert.equal(reasoning, "思考");
  const toolCalls = events.find((e) => e.type === "toolCalls");
  assert.ok(toolCalls && toolCalls.type === "toolCalls");
  assert.equal(toolCalls.calls[0].name, "draft");
  assert.deepEqual(JSON.parse(toolCalls.calls[0].arguments), { content: "草稿" });
  const usage = events.find((e) => e.type === "usage");
  assert.ok(usage && usage.type === "usage");
  assert.equal(usage.usage.promptTokens, 12);
  assert.equal(usage.usage.completionTokens, 5);
  assert.equal(usage.usage.cachedTokens, 2);
  const done = events.find((e) => e.type === "done");
  assert.ok(done && done.type === "done");
  assert.equal(done.finishReason, "tool_calls");
});
