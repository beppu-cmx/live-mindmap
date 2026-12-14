import { buildPrompt, STATELESS_DIFF_SYSTEM } from "./claudePrompt.ts";
import { type DiffInput, type DiffUsage, DiffUpdatePaused } from "./core/index.ts";
import { httpDiffFormat } from "./httpDiffOutput.ts";
import { Effect, Predicate, Schema, Stream } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { accessToken, ChatgptEndpoints } from "./chatgptAuth.ts";
import { authPath, chatgptRefusal, ChatgptUnavailable } from "./chatgptAuthStore.ts";
import { probeRequest, SYSTEM } from "./localPrompt.ts";
import type { Classify, LocalModel } from "./localDiffUpdater.ts";
import { KATAKANA_JSON_SCHEMA, KATAKANA_SYSTEM, KatakanaOutput, katakanaPrompt, toAnswers } from "./katakanaPrompt.ts";
import type { ExecutableModel } from "./modelSelection.ts";

export class ChatgptOutputInvalid extends Schema.TaggedError<ChatgptOutputInvalid>()("ChatgptOutputInvalid", {
  message: Schema.String,
}) {}

const ResponseUsage = Schema.Struct({
  input_tokens: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  output_tokens: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  input_tokens_details: Schema.optionalKey(Schema.NullOr(Schema.Struct({
    cached_tokens: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  }))),
});

const Event = Schema.Struct({
  type: Schema.String,
  delta: Schema.optionalKey(Schema.String),
  response: Schema.optionalKey(Schema.Struct({
    status: Schema.optionalKey(Schema.String),
    model: Schema.optionalKey(Schema.NullOr(Schema.String)),
    usage: Schema.optionalKey(Schema.NullOr(ResponseUsage)),
  })),
});
const UsageLimit = Schema.Struct({ error: Schema.Struct({ code: Schema.Literal("subscription_sharing_usage_limit_exceeded") }) });
const ErrorBody = Schema.Struct({ error: Schema.Struct({ message: Schema.NonEmptyString }) });

const usageOf = (
  usage: typeof ResponseUsage.Type | null | undefined,
  model: string,
): DiffUsage | undefined => {
  if (usage === undefined || usage === null) return undefined;
  const totalInput = Math.max(0, Math.trunc(usage.input_tokens ?? 0));
  const cacheRead = Math.min(totalInput, Math.max(0, Math.trunc(usage.input_tokens_details?.cached_tokens ?? 0)));
  return {
    input: totalInput - cacheRead,
    cacheWrite: 0,
    cacheRead,
    output: Math.max(0, Math.trunc(usage.output_tokens ?? 0)),
    model,
  };
};

const FORBIDDEN_EXTRA_BODY_KEYS = new Set([
  "tools",
  "previous_response_id",
  "temperature",
  "max_tokens",
  "max_output_tokens",
  "messages",
]);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  Predicate.isObject(value) && !Array.isArray(value);

const mapSchemaRecord = (value: unknown): Record<string, unknown> | undefined =>
  isPlainRecord(value)
    ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toStrictJsonSchema(v)]))
    : undefined;

const toStrictJsonSchema = (node: unknown): unknown => {
  if (!isPlainRecord(node)) return node;
  const record: Record<string, unknown> = { ...node };
  const properties = mapSchemaRecord(record.properties);
  if (properties !== undefined) record.properties = properties;
  const defs = mapSchemaRecord(record.$defs);
  if (defs !== undefined) record.$defs = defs;
  if (Array.isArray(record.anyOf)) record.anyOf = record.anyOf.map(toStrictJsonSchema);
  if (record.items !== undefined) record.items = toStrictJsonSchema(record.items);
  if (record.type === "object") {
    record.required = Object.keys(properties ?? {});
    record.additionalProperties = false;
  }
  return record;
};

const readSse = Effect.fnUntraced(function* (
  stream: Stream.Stream<Uint8Array, import("effect/http").HttpClientError.HttpClientError>,
  fallbackModel: string,
) {
  let text = "", data: string[] = [];
  let completed = false;
  let usage: DiffUsage | undefined;
  const event = Effect.fnUntraced(function* () {
    if (data.length === 0) return;
    const raw = data.join("\n");
    data = [];
    if (raw === "[DONE]") return;
    const value = yield* Schema.decodeEffect(Schema.fromJsonString(Event))(raw);
    switch (value.type) {
      case "response.output_text.delta":
        if (completed || value.delta === undefined) return yield* chatgptRefusal("ChatGPT の応答が不正です");
        text += value.delta;
        break;
      case "response.completed":
        if (completed || value.response?.status !== "completed") return yield* chatgptRefusal("ChatGPT の応答が未完了です");
        completed = true;
        usage = usageOf(value.response.usage, value.response.model ?? fallbackModel);
        break;
      case "response.failed": case "response.incomplete": case "error":
        return yield* chatgptRefusal("ChatGPT の応答が失敗しました");
    }
  });
  yield* stream.pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach((line) => {
    if (line === "") return event();
    if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    return Effect.void;
  }));
  if (!completed || data.length > 0) return yield* chatgptRefusal("ChatGPT の応答が完了する前に接続が終了しました");
  return usage === undefined ? { text } : { text, usage };
});

const responsesRequestBody = (
  model: Extract<ExecutableModel, { route: "chatgpt" }>,
  instructions: string,
  prompt: string,
  jsonSchema: object,
) => {
  const extra = model.extraBody;
  const safeExtra = extra === undefined
    ? {}
    : Object.fromEntries(Object.entries(extra).filter(([key]) => !FORBIDDEN_EXTRA_BODY_KEYS.has(key)));
  const extraText = isPlainRecord(extra?.text) ? extra.text : undefined;
  return {
    ...safeExtra,
    model: model.model,
    instructions,
    input: [{ role: "user", content: prompt }],
    store: false,
    stream: true,
    text: {
      ...extraText,
      format: { type: "json_schema", name: "diff", strict: true, schema: toStrictJsonSchema(jsonSchema) },
    },
  };
};

export const prepareChatgpt = Effect.fnUntraced(function* (model: Extract<ExecutableModel, { route: "chatgpt" }>) {
  const path = yield* authPath.pipe(
    Effect.mapError(() => chatgptRefusal("ChatGPT の資格情報を読み込めません")),
  );
  const endpoints = yield* ChatgptEndpoints;
  const services = yield* Effect.context<import("effect").FileSystem.FileSystem | HttpClient.HttpClient>();
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.withScope);
  const exchange = Effect.fnUntraced(function* (instructions: string, prompt: string, jsonSchema: object) {
    const token = yield* accessToken(path).pipe(Effect.provideContext(services), Effect.provideService(ChatgptEndpoints, endpoints));
    const response = yield* HttpClientRequest.post(endpoints.responses).pipe(
      HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
      HttpClientRequest.bodyJson(responsesRequestBody(model, instructions, prompt, jsonSchema)),
      Effect.flatMap(client.execute),
    );
    if (response.status === 400) {
      const parsed = yield* response.text.pipe(
        Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(ErrorBody))),
        Effect.result,
      );
      const detail = parsed._tag === "Success" ? parsed.success.error.message.replaceAll(/[\r\n]+/g, " ").trim() : "";
      return yield* new ChatgptUnavailable({ message: detail ? `ChatGPT が HTTP 400 を返しました: ${detail}` : "ChatGPT が HTTP 400 を返しました" });
    }
    if (response.status === 401) return yield* chatgptRefusal("ChatGPT のトークンが期限切れか、利用できません");
    if (response.status === 403) return yield* chatgptRefusal("ChatGPT の対象プラン（Plus・Pro）ではないか、プラン利用が許可されていません");
    if (response.status === 429) {
      const limit = yield* response.text.pipe(
        Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(UsageLimit))),
        Effect.result,
      );
      if (limit._tag === "Success") return yield* new DiffUpdatePaused({ reason: "ChatGPT の利用上限", message: "ChatGPT の利用上限" });
    }
    if (response.status < 200 || response.status >= 300) return yield* chatgptRefusal(`ChatGPT が HTTP ${response.status} を返しました`);
    return yield* readSse(response.stream, model.model);
  }, Effect.scoped, Effect.timeout("5 minutes"));
  const refuse = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(
    Effect.mapError((error) => Schema.is(ChatgptUnavailable)(error) || Schema.is(DiffUpdatePaused)(error) ? error : chatgptRefusal("ChatGPT の応答を取得・検証できません")),
  );
  const invalidOutput = () => new ChatgptOutputInvalid({ message: "ChatGPT の応答がスキーマに合いません" });
  const classify = (input: Parameters<Classify>[0]) => refuse(exchange(SYSTEM, input.prompt, input.jsonSchema)).pipe(
    Effect.flatMap(({ text }) => Schema.decodeEffect(Schema.fromJsonString(input.schema), { onExcessProperty: "error" })(text).pipe(
      Effect.mapError(invalidOutput),
    )),
  );
  yield* classify(probeRequest());
  const katakana: LocalModel["katakana"] = (words) => refuse(exchange(KATAKANA_SYSTEM, katakanaPrompt(words), KATAKANA_JSON_SCHEMA)).pipe(
    Effect.flatMap(({ text }) => Schema.decodeEffect(Schema.fromJsonString(KatakanaOutput), { onExcessProperty: "error" })(text).pipe(
      Effect.mapError(invalidOutput),
    )),
    Effect.map(toAnswers),
  );
  const update = (input: DiffInput) => {
    const format = httpDiffFormat(input.criteria);
    return refuse(exchange(STATELESS_DIFF_SYSTEM, buildPrompt(input), format.schema)).pipe(
      Effect.flatMap(({ text, usage }) => format.decode(text).pipe(
        Effect.mapError(invalidOutput),
        Effect.map((decoded) => ({ ...decoded, ...(usage === undefined ? {} : { usage }) })),
      )),
    );
  };
  return { classify, katakana, update };
});
