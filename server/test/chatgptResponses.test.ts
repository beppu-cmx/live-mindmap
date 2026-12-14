import { forbiddenManagedDeps } from "./fixtures/forbiddenManagedDeps.ts";
import { assertStrictJsonSchema } from "./fixtures/strictJsonSchema.ts";
import { describe, expect, it } from "@effect/vitest";
import { Clock, ConfigProvider, Context, Effect, FileSystem, Layer, Result, Schema } from "effect";
import { HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { applyOps, DiffUpdater, emptyMap, makeSession, type DiffInput, type LogEvent } from "../src/core/index.ts";
import { buildPrompt, STATELESS_DIFF_SYSTEM } from "../src/claudePrompt.ts";
import { prepareUpdaterLayer } from "../src/diffUpdater.ts";
import { unusedApple } from "./fixtures/appleIntelligence.ts";
import { unusedSpawner } from "./fixtures/fakeSpawner.ts";
import { CHATGPT_HOME, CHATGPT_MODEL, chatgptCredentials, classification, completedSse, encodedRequestBody, fakeChatgptFiles, fakeChatgptHttp, jsonRequestBody, sseEvent } from "./fixtures/chatgpt.ts";
import { collectLog } from "./fixtures/sessionLayers.ts";

const input: DiffInput = { map: emptyMap("定例"), recent: [], fresh: [{ id: "r1", track: "相手", start: 0, end: 1, text: "面接官は3人です。求人票を直します！" }] };
const probe = classification([{ 種類: "なし" }]);
const addOp = (fields: { ref: string; parent: string; kind: string; text: string; evidence: string[]; assignee?: string | null; due?: string | null }) => ({
  op: "add", assignee: null, assigneeSpeaker: null, due: null, digression: null, ...fields,
});
const diffResponse = (ops: readonly object[]) => ({ ops, names: null });
const open = Effect.fnUntraced(function* (extraBody: Record<string, unknown>) {
  const layer = yield* prepareUpdaterLayer({ ...CHATGPT_MODEL, extraBody });
  return Context.get(yield* Effect.provide(Effect.context<DiffUpdater>(), layer), DiffUpdater);
});
const provide = <A, E, R>(effect: Effect.Effect<A, E, R>, files: ReturnType<typeof fakeChatgptFiles>, http: ReturnType<typeof fakeChatgptHttp>) => effect.pipe(
  Effect.provideService(FileSystem.FileSystem, files.fs), Effect.provideService(HttpClient.HttpClient, http.client),
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ HOME: CHATGPT_HOME }))), Effect.provide(unusedApple), Effect.provide(unusedSpawner), Effect.provide(forbiddenManagedDeps),
);
const response = (text: string) => new Response(text, { headers: { "content-type": "text/event-stream" } });

const responsesRequest = Schema.Struct({
  input: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.String })),
});

describe("ChatGPT の差分更新と通常失敗後の状態", () => {
  it.effect.each([false, true])("判断軸の有無=%sでも補足を Responses へ提示し、削除結果を受け取る", (withCriteria) => Effect.gen(function* () {
    const files = fakeChatgptFiles(chatgptCredentials((yield* Clock.currentTimeMillis) + 3_600_000));
    const map = applyOps(emptyMap("運用"), [{ op: "add", ref: "t", parent: "root", kind: "議題", text: "SLA", evidence: ["r1"] }], new Set(["r1"]), { round: 1, at: 1 }, new Map()).map;
    map.nodes.n2 = { id: "n2", parent: "n1", kind: "補足", text: "サービス水準の合意", evidence: ["r1"], origin: "会議の外" };
    map.order.push("n2");
    map.nextId = 3;
    const http = fakeChatgptHttp((_request, call) => response(completedSse(call === 1 ? probe
      : diffResponse([{ op: "delete", node: "n2" }]))));
    yield* provide(Effect.gen(function* () {
      const updater = yield* open({});
      const result = yield* updater.update({ ...input, map, fresh: [{ ...input.fresh[0]!, text: "その説明は違う意味です。" }], ...(withCriteria ? { criteria: ["運用負荷"] } : {}) });
      expect(result.ops).toEqual([{ op: "delete", node: "n2" }]);
      const body = Schema.decodeUnknownSync(Schema.Struct({ instructions: Schema.String, input: Schema.Array(Schema.Struct({ content: Schema.String })) }))(jsonRequestBody(http.requests[1]!));
      expect(body.input[0]!.content).toContain("サービス水準の合意");
      expect(body.instructions).toMatch(/会議[^\n]*誤り[^\n]*ときだけ/);
    }), files, http);
  }));

  it.effect("判断軸があると Responses で関係づけ更新を受け取り、軸を記載順で送る", () => Effect.gen(function* () {
    const files = fakeChatgptFiles(chatgptCredentials((yield* Clock.currentTimeMillis) + 3_600_000));
    const criteria = ["採用のしやすさ", "運用負荷"];
    const ops = [{ op: "update", node: "n1", evidence: ["r1"], criteria: [] }];
    const http = fakeChatgptHttp((request, call) => {
      if (call === 1) return response(completedSse(probe));
      const body = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.Struct({ format: Schema.Struct({ schema: Schema.Unknown }) }) }))(jsonRequestBody(request));
      assertStrictJsonSchema(body.text.format.schema);
      expect(JSON.stringify(body.text.format.schema)).toContain('"criteria"');
      return response(completedSse({ ops: ops.map((op) => ({ text: null, planStatus: null, assignee: null, assigneeSpeaker: null, digression: null, ...op })), names: null }));
    });
    yield* provide(Effect.gen(function* () {
      const updater = yield* open({});
      expect((yield* updater.update({ ...input, criteria })).ops).toEqual(ops);
      const body = Schema.decodeUnknownSync(Schema.Struct({ input: Schema.Array(Schema.Struct({ content: Schema.String })) }))(jsonRequestBody(http.requests[1]!));
      const prompt = body.input[0]!.content;
      expect(prompt.indexOf(criteria[0]!)).toBeGreaterThanOrEqual(0);
      expect(prompt.indexOf(criteria[1]!)).toBeGreaterThan(prompt.indexOf(criteria[0]!));
    }), files, http);
  }));

  it.effect("判断軸がなくても複数の発言を1回の差分更新要求でまとめて送る", () => Effect.gen(function* () {
    const files = fakeChatgptFiles(chatgptCredentials((yield* Clock.currentTimeMillis) + 3_600_000));
    const http = fakeChatgptHttp((_request, call) => response(completedSse(call === 1 ? probe : diffResponse([]))));
    yield* provide(Effect.gen(function* () {
      const updater = yield* open({});
      const fresh = [
        { ...input.fresh[0]!, text: "第一文。第二文。第三文。第四文。" },
        { ...input.fresh[0]!, id: "r2", text: "第五文。" },
        { ...input.fresh[0]!, id: "r3", text: "第六文。" },
      ];
      const result = yield* updater.update({ ...input, fresh });
      expect(http.requests).toHaveLength(2);
      const body = Schema.decodeUnknownSync(responsesRequest)(jsonRequestBody(http.requests[1]!));
      for (const sentence of ["第一文。", "第四文。", "第五文。", "第六文。"]) expect(body.input[0]!.content).toContain(sentence);
      expect(result.ops).toEqual([]);
    }), files, http);
  }));

  it.effect("同じ Session の正常更新後に500が返っても restarting・stopped にならない", () => Effect.gen(function* () {
    const files = fakeChatgptFiles(chatgptCredentials((yield* Clock.currentTimeMillis) + 3_600_000));
    const http = fakeChatgptHttp((_request, call) => call === 3
      ? new Response(JSON.stringify({ error: { code: "server_error" } }), { status: 500 })
      : response(completedSse(call === 1 ? probe : diffResponse([addOp({ ref: "t1", parent: "root", kind: "議題", text: "採用", evidence: ["r1"] })]))));
    yield* provide(Effect.gen(function* () {
      const layer = yield* prepareUpdaterLayer(CHATGPT_MODEL);
      const events: LogEvent[] = [];
      const session = yield* makeSession({ title: "定例" }).pipe(Effect.provide(Layer.merge(layer, collectLog(events))));
      const first = { ...input.fresh[0]!, text: "面接官は3人です。" };
      yield* session.push(first);
      yield* session.idle;
      const initialDiffs = events.filter((event) => event.type === "diff");
      expect(initialDiffs).toHaveLength(1);
      expect(initialDiffs[0]!.ops.length).toBeGreaterThan(0);
      expect(yield* session.diffUpdate).toEqual({ status: "running" });
      yield* session.push({ ...first, id: "r2", text: "次の発言です。" });
      yield* session.idle;
      expect(http.requests).toHaveLength(3);
      const body = Schema.decodeUnknownSync(responsesRequest)(jsonRequestBody(http.requests[2]!));
      expect(body.input[0]!.content).toContain("次の発言です。");
      const diffs = events.filter((event) => event.type === "diff");
      expect(diffs).toHaveLength(2);
      expect(diffs[1]).toMatchObject({ ops: [], error: expect.stringContaining("500") });
      expect(yield* session.unreflectedRemarks).toEqual([]);
      expect(yield* session.diffUpdate).toEqual({ status: "running" });
      expect(events.filter((event) => event.type.startsWith("diff-update-"))).toEqual([]);
    }), files, http);
  }));
});

describe("ChatGPT Responses（C03）", () => {
  it.effect("strict な差分更新要求を Responses に送り、UTF-8・イベント境界をまたぐ SSE から操作へ届く", () => Effect.gen(function* () {
    const files = fakeChatgptFiles(chatgptCredentials((yield* Clock.currentTimeMillis) + 3_600_000));
    const answer = diffResponse([
      addOp({ ref: "t1", parent: "root", kind: "議題", text: "採用", evidence: ["r1"] }),
      addOp({ ref: "p1", parent: "t1", kind: "要点", text: "面接官は3人", evidence: ["r1"] }),
      addOp({ ref: "d1", parent: "t1", kind: "TODO", text: "求人票を直す", evidence: ["r1"], assignee: "佐藤", due: "来週" }),
    ]);
    const http = fakeChatgptHttp((_request, call) => {
      const bytes = new TextEncoder().encode(completedSse(call === 1 ? probe : answer));
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        for (let offset = 0; offset < bytes.length; offset += 7) controller.enqueue(bytes.slice(offset, offset + 7));
        controller.close();
      } }), { headers: { "content-type": "text/event-stream" } });
    });
    yield* provide(Effect.gen(function* () {
      const updater = yield* open({ tools: [{ type: "web_search" }], previous_response_id: "forbidden", store: true, stream: false, model: "wrong" });
      const result = yield* updater.update(input);
      expect(http.requests).toHaveLength(2);
      const request = http.requests[1]!;
      const body = jsonRequestBody(request);
      expect([request.method, request.url]).toEqual(["POST", "https://api.openai.com/v1/responses"]);
      expect(request.headers.authorization).toBe("Bearer synthetic-access");
      const sentSchema = (body.text as { format: { schema: Record<string, unknown> } }).format.schema;
      assertStrictJsonSchema(sentSchema);
      expect(JSON.stringify(sentSchema)).not.toContain('"criteria"');
      expect(body).toMatchObject({ model: CHATGPT_MODEL.model, store: false, stream: true, instructions: STATELESS_DIFF_SYSTEM,
        text: { format: { type: "json_schema", strict: true } } });
      expect(body.input).toEqual([{ role: "user", content: buildPrompt(input) }]);
      for (const key of ["tools", "previous_response_id", "temperature", "max_tokens", "max_output_tokens", "messages"]) expect(Object.hasOwn(body, key)).toBe(false);
      const applied = applyOps(input.map, result.ops, new Set(["r1"]), { round: 1, at: 1 }, new Map());
      expect(applied.dropped).toEqual([]);
      expect(Object.values(applied.map.nodes).filter((n) => n.kind !== "会議").map((n) => [n.kind, n.text, n.evidence])).toEqual([
        ["議題", "採用", ["r1"]], ["要点", "面接官は3人", ["r1"]], ["TODO", "求人票を直す", ["r1"]],
      ]);
      expect(Object.values(applied.map.nodes).find((n) => n.kind === "TODO")).toMatchObject({ assignee: "佐藤", due: "来週" });
    }), files, http);
  }));

  it.effect("extraBody の安全な設定を Responses 要求へ渡し、text.format は strict json_schema のまま保つ", () => Effect.gen(function* () {
    const files = fakeChatgptFiles(chatgptCredentials((yield* Clock.currentTimeMillis) + 3_600_000));
    const http = fakeChatgptHttp((_request, call) => response(completedSse(call === 1 ? probe : diffResponse([]))));
    yield* provide(Effect.gen(function* () {
      const updater = yield* open({
        reasoning: { effort: "medium" },
        text: { verbosity: "low", format: { type: "text" } },
        temperature: 0.7,
        max_tokens: 100,
        max_output_tokens: 100,
        messages: [{ role: "user", content: "ignored" }],
      });
      yield* updater.update(input);
      expect(http.requests).toHaveLength(2);
      for (const request of http.requests) {
        const body = jsonRequestBody(request);
        expect(body).toMatchObject({
          model: CHATGPT_MODEL.model,
          store: false,
          stream: true,
          reasoning: { effort: "medium" },
          text: { verbosity: "low", format: { type: "json_schema", name: "diff", strict: true } },
        });
        assertStrictJsonSchema((body.text as { format: { schema: Record<string, unknown> } }).format.schema);
        for (const key of ["tools", "previous_response_id", "temperature", "max_tokens", "max_output_tokens", "messages"]) {
          expect(Object.hasOwn(body, key)).toBe(false);
        }
      }
    }), files, http);
  }));

  it.effect("katakana は語を 1 回の要求にまとめ、読みの instructions・schema で送り、語ごとのカタカナを返す。差分更新の要求とは別の instructions と schema", () => Effect.gen(function* () {
    const files = fakeChatgptFiles(chatgptCredentials((yield* Clock.currentTimeMillis) + 3_600_000));
    const http = fakeChatgptHttp((_request, call) => response(completedSse(call === 1 ? probe
      : { readings: [{ word: "Notion", katakana: "ノーション" }, { word: "Figma", katakana: "フィグマ" }] })));
    yield* provide(Effect.gen(function* () {
      const updater = yield* open({});
      const answer = yield* updater.katakana!(["Notion", "Figma"]);
      expect(answer).toEqual([{ surface: "Notion", katakana: "ノーション" }, { surface: "Figma", katakana: "フィグマ" }]);
      expect(http.requests).toHaveLength(2);
      const body = jsonRequestBody(http.requests[1]!);
      expect(body).toMatchObject({ model: CHATGPT_MODEL.model, store: false, stream: true, text: { format: { type: "json_schema", strict: true } } });
      expect(body.instructions).not.toBe(STATELESS_DIFF_SYSTEM);
      expect(JSON.stringify(body.input)).toContain("Notion");
      expect(JSON.stringify(body.input)).toContain("Figma");
      expect(JSON.stringify((body.text as { format: { schema: unknown } }).format.schema)).toContain("readings");
    }), files, http);
  }));

  it.effect("katakana の要求が失敗（切断）したら失敗として返り、空の答えにはならない", () => Effect.gen(function* () {
    const files = fakeChatgptFiles(chatgptCredentials((yield* Clock.currentTimeMillis) + 3_600_000));
    const http = fakeChatgptHttp((_request, call) => response(call === 1 ? completedSse(probe)
      : sseEvent({ type: "response.output_text.delta", delta: JSON.stringify({ readings: [{ word: "Notion", katakana: "ノーション" }] }) })));
    yield* provide(Effect.gen(function* () {
      const updater = yield* open({});
      expect(Result.isFailure(yield* Effect.result(updater.katakana!(["Notion"])))).toBe(true);
    }), files, http);
  }));

  it.effect.each([
    { name: "failed", terminal: sseEvent({ type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded" } } }) },
    { name: "incomplete", terminal: sseEvent({ type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } }) },
    { name: "error", terminal: sseEvent({ type: "error", error: { code: "server_error" } }) },
    { name: "切断", terminal: "" },
  ])("生成済みの JSON があっても $name は操作として返さない", ({ terminal }) => Effect.gen(function* () {
    const files = fakeChatgptFiles(chatgptCredentials((yield* Clock.currentTimeMillis) + 3_600_000));
    const http = fakeChatgptHttp((_request, call) => response(call === 1 ? completedSse(probe)
      : sseEvent({ type: "response.output_text.delta", delta: JSON.stringify(diffResponse([addOp({ ref: "t1", parent: "root", kind: "議題", text: "生成済み", evidence: ["r1"] })])) }) + terminal));
    yield* provide(Effect.gen(function* () {
      const updater = yield* open({});
      expect(Result.isFailure(yield* Effect.result(updater.update(input)))).toBe(true);
      expect(http.requests).toHaveLength(2);
    }), files, http);
  }));

  it.effect.each([
    { condition: "未定義の操作", payload: diffResponse([{ op: "unknown" }]) },
    { condition: "必須属性の欠落", payload: diffResponse([{ op: "add", ref: "t1", parent: "root", kind: "議題", text: "採用", evidence: ["r1"] }]) },
  ])("completed でも $condition は ChatgptOutputInvalid で拒否し login chatgpt を案内しない", ({ payload }) => Effect.gen(function* () {
    const files = fakeChatgptFiles(chatgptCredentials((yield* Clock.currentTimeMillis) + 3_600_000));
    const http = fakeChatgptHttp((_request, call) => response(completedSse(call === 1 ? probe : payload)));
    yield* provide(Effect.gen(function* () {
      const updater = yield* open({});
      const error = yield* Effect.flip(updater.update(input));
      expect(error._tag).toBe("ChatgptOutputInvalid");
      expect(error.message).not.toContain("login chatgpt");
      expect(http.requests).toHaveLength(2);
    }), files, http);
  }));

  it.effect("response.completed の usage を uncached input と cacheRead に分けて DiffUsage として返す", () => Effect.gen(function* () {
    const files = fakeChatgptFiles(chatgptCredentials((yield* Clock.currentTimeMillis) + 3_600_000));
    const http = fakeChatgptHttp((_request, call) => response(call === 1
      ? completedSse(probe)
      : sseEvent({ type: "response.output_text.delta", delta: JSON.stringify(diffResponse([])) })
        + sseEvent({
          type: "response.completed",
          response: {
            id: "synthetic-response",
            status: "completed",
            model: "gpt-test-2026",
            usage: { input_tokens: 1000, output_tokens: 120, input_tokens_details: { cached_tokens: 400 } },
          },
        })));
    yield* provide(Effect.gen(function* () {
      const updater = yield* open({});
      const result = yield* updater.update(input);
      expect(result.usage).toEqual({
        input: 600,
        cacheWrite: 0,
        cacheRead: 400,
        output: 120,
        model: "gpt-test-2026",
      });
    }), files, http);
  }));

  it.effect("probe の応答がスキーマに合わないときは login chatgpt を案内しない", () => Effect.gen(function* () {
    const files = fakeChatgptFiles(chatgptCredentials((yield* Clock.currentTimeMillis) + 3_600_000));
    const http = fakeChatgptHttp(() => response(completedSse({ unexpected: true })));
    const error = yield* provide(Effect.flip(open({})), files, http);
    expect(error.message).toContain("スキーマ");
    expect(error.message).not.toContain("login chatgpt");
  }));

  it.effect("probe と判断軸なしの更新要求の双方が strict JSON Schema を送り、応答を受け取れる", () => Effect.gen(function* () {
    const files = fakeChatgptFiles(chatgptCredentials((yield* Clock.currentTimeMillis) + 3_600_000));
    const schemaRequest = Schema.Struct({ text: Schema.Struct({ format: Schema.Struct({ schema: Schema.Unknown }) }) });
    const http = fakeChatgptHttp((request, call) => {
      const body = Schema.decodeUnknownSync(schemaRequest)(jsonRequestBody(request));
      assertStrictJsonSchema(body.text.format.schema);
      return response(completedSse(call === 1 ? { ...probe, 補足の削除: [], 脱線: [] } : diffResponse([])));
    });
    yield* provide(Effect.gen(function* () {
      const updater = yield* open({});
      const result = yield* updater.update({ ...input, fresh: [{ ...input.fresh[0]!, text: "はい。" }] });
      expect(http.requests).toHaveLength(2);
      expect(result.ops).toEqual([]);
    }), files, http);
  }));

  it.effect("HTTP 400 の JSON エラーは error.message を含めて返し、login chatgpt を案内しない", () => Effect.gen(function* () {
    const files = fakeChatgptFiles(chatgptCredentials((yield* Clock.currentTimeMillis) + 3_600_000));
    const detail = "Invalid schema for response_format 'diff': Missing '補足の削除'.";
    const http = fakeChatgptHttp(() => new Response(JSON.stringify({
      error: { message: detail, type: "invalid_request_error", param: "text.format.schema", code: "invalid_json_schema" },
    }), { status: 400, headers: { "content-type": "application/json" } }));
    const error = yield* provide(Effect.flip(open({})), files, http);
    expect(error.message).toContain("400");
    expect(error.message).toContain(detail);
    expect(error.message).not.toContain("login chatgpt");
  }));

  it.effect("HTTP 400 の非 JSON 応答でも 400 を返し、login chatgpt を案内しない", () => Effect.gen(function* () {
    const files = fakeChatgptFiles(chatgptCredentials((yield* Clock.currentTimeMillis) + 3_600_000));
    const http = fakeChatgptHttp(() => new Response("bad request", { status: 400, headers: { "content-type": "text/plain" } }));
    const error = yield* provide(Effect.flip(open({})), files, http);
    expect(error.message).toContain("400");
    expect(error.message).not.toContain("login chatgpt");
  }));
});

describe("資格情報の期限前更新（C02）", () => {
  it.live("同じ認証ファイルを使う独立した2つの準備処理は更新を直列化し、ローテーション後の値を再読込する", () => Effect.gen(function* () {
    const files = fakeChatgptFiles(chatgptCredentials((yield* Clock.currentTimeMillis) + 60_000));
    const forms: URLSearchParams[] = [];
    const http = fakeChatgptHttp((request) => {
      if (request.url.endsWith("/oauth/token")) {
        forms.push(new URLSearchParams(encodedRequestBody(request)));
        return Effect.sleep(10).pipe(Effect.as(new Response(JSON.stringify({
          access_token: "rotated-access", refresh_token: "rotated-refresh", expires_in: 3600,
          scope: "openid offline_access resource.invoke chatgpt.tokens.use.direct",
        }), { headers: { "content-type": "application/json" } })));
      }
      return response(completedSse(probe));
    });
    yield* provide(Effect.all([open({}), open({})], { concurrency: 2 }), files, http);
    expect(forms).toHaveLength(1);
    expect(forms[0]!.get("refresh_token")).toBe("synthetic-refresh");
    expect(http.requests.filter((r) => r.url.endsWith("/responses")).map((r) => r.headers.authorization)).toEqual(["Bearer rotated-access", "Bearer rotated-access"]);
    expect(JSON.parse(files.files.get(files.authPath)!.text)).toMatchObject({ access_token: "rotated-access", refresh_token: "rotated-refresh" });
  }));

  it.effect("同じ updater の旧トークン → 時間経過 → 更新・原子的保存 → 新トークンを連続観測する", () => Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const files = fakeChatgptFiles(chatgptCredentials(now + 3_600_000));
    const forms: URLSearchParams[] = [];
    const http = fakeChatgptHttp((request, call) => {
      if (request.url.endsWith("/oauth/token")) {
        forms.push(new URLSearchParams(encodedRequestBody(request)));
        return new Response(JSON.stringify({ access_token: "rotated-access", refresh_token: "rotated-refresh", expires_in: 3600, token_type: "Bearer", scope: "openid offline_access resource.invoke chatgpt.tokens.use.direct" }), { headers: { "content-type": "application/json" } });
      }
      return response(completedSse(call === 1 ? probe : diffResponse([])));
    });
    yield* provide(Effect.gen(function* () {
      const updater = yield* open({});
      yield* updater.update(input);
      expect(forms).toEqual([]);
      yield* TestClock.adjust(58 * 60_000);
      yield* updater.update(input);
      yield* updater.update(input);
      expect(forms).toHaveLength(1);
      expect(Object.fromEntries(forms[0]!)).toMatchObject({ grant_type: "refresh_token", client_id: "synthetic-client", refresh_token: "synthetic-refresh", resource: "https://api.openai.com/v1" });
      const requests = http.requests.filter((r) => r.url.endsWith("/responses"));
      expect(requests.map((r) => r.headers.authorization)).toEqual(["Bearer synthetic-access", "Bearer synthetic-access", "Bearer rotated-access", "Bearer rotated-access"]);
      const saved = files.files.get(files.authPath)!;
      expect(JSON.parse(saved.text)).toMatchObject({ access_token: "rotated-access", refresh_token: "rotated-refresh" });
      expect(saved.mode).toBe(0o600);
      expect(files.renames.filter((r) => r.to === files.authPath)).toEqual([expect.objectContaining({ mode: 0o600 })]);
      expect(files.writes.some((w) => w.path === files.authPath)).toBe(false);
      expect(files.writes.every((w) => w.mode === 0o600)).toBe(true);
    }), files, http);
  }));

  it.effect("更新の書戻しが失敗したら旧ファイルを保持し、推論を送らない", () => Effect.gen(function* () {
    const original = chatgptCredentials((yield* Clock.currentTimeMillis) + 60_000);
    const files = fakeChatgptFiles(original);
    files.control.failRename = true;
    const http = fakeChatgptHttp(() => new Response(JSON.stringify({ access_token: "rotated-access", refresh_token: "rotated-refresh", expires_in: 3600, scope: original.scopes.join(" ") }), { headers: { "content-type": "application/json" } }));
    const result = yield* provide(Effect.result(open({})), files, http);
    expect(Result.isFailure(result)).toBe(true);
    expect(http.requests.map((r) => r.url)).toEqual(["https://auth.openai.com/api/accounts/oauth/token"]);
    expect(JSON.parse(files.files.get(files.authPath)!.text)).toEqual(original);
    expect([...files.files.keys()]).toEqual([files.authPath]);
  }));
});
