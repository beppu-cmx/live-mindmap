import { unusedApple } from "./fixtures/appleIntelligence.ts";
import { readyManagedDeps } from "./fixtures/readyManagedDeps.ts";
import { defaultClaude } from "../src/modelSelection.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeHttpClient, NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Clock, ConfigProvider, Console, Deferred, Duration, Effect, Fiber, Layer, Predicate, Result } from "effect";
import { CliError } from "effect/cli";
import { HttpServerError } from "effect/http";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, vi } from "vitest";
import { MapCapture } from "../src/capture.ts";
import { ReviewBuild } from "../src/review.ts";
import { runCli } from "../src/cli.ts";
import { type DiffInput, type Op, type Snapshot } from "../src/core/index.ts";
import { fakeListener } from "./fakeListener.ts";
import { fakeAudioMix } from "./fixtures/audioMix.ts";
import { fakeScreenJpeg } from "./fixtures/screenJpeg.ts";

const external = vi.hoisted(() => ({ openClaudeUpdater: vi.fn(), openListener: vi.fn() }));
vi.mock("../src/claude.ts", async () => (await import("./fixtures/claudeModule.ts")).fakeClaudeModule(() => external.openClaudeUpdater()));
vi.mock("../src/http.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/http.ts")>(),
  openListener: external.openListener,
}));

const fixture = join(import.meta.dirname, "fixtures/short.transcript.json");
const directory = Effect.acquireRelease(
  Effect.tryPromise(() => mkdtemp(join(tmpdir(), "live-mindmap-effect-cli-"))),
  (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
);

const trackedClock = (clock: Clock.Clock, pending: number[]): Clock.Clock => ({
  currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
  currentTimeMillis: clock.currentTimeMillis,
  currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
  currentTimeNanos: clock.currentTimeNanos,
  monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: clock.monotonicTimeNanos,
  sleep: (duration) => Effect.suspend(() => {
    const millis = Math.round(Duration.toMillis(duration));
    pending.push(millis);
    return clock.sleep(duration).pipe(Effect.ensuring(Effect.sync(() => {
      const index = pending.indexOf(millis);
      if (index >= 0) pending.splice(index, 1);
    })));
  }),
});

const sleepsRegistered = (pending: readonly number[], expected: readonly number[]) => Effect.gen(function* () {
  const key = (values: readonly number[]) => [...values].sort((x, y) => x - y).join(",");
  for (let i = 0; i < 500; i++) {
    if (key(pending) === key(expected)) return;
    yield* TestClock.withLive(Effect.sleep(10));
  }
  return yield* Effect.die(new Error(`待ちが登録されなかった: 期待 [${expected.join(", ")}]、実際 [${pending.join(", ")}]`));
});

interface FakeResponse { readonly status: number; readonly contentType: string; readonly body: string }
const fakeServer = (respond: FakeResponse) => Effect.acquireRelease(
  Effect.callback<{ readonly port: number; readonly requests: { method: string; url: string; body: string }[]; close: () => Promise<void> }>((resume) => {
    const requests: { method: string; url: string; body: string }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        requests.push({ method: req.method ?? "", url: req.url ?? "", body: Buffer.concat(chunks).toString("utf8") });
        res.writeHead(respond.status, { "content-type": respond.contentType });
        res.end(respond.body);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      resume(Effect.succeed({
        port: (server.address() as AddressInfo).port,
        requests,
        close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }),
      }));
    });
  }),
  (server) => Effect.promise(() => server.close()),
);

function dependencies(sessionsDir: string, port = "12345") {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const captures: Snapshot[] = [];
  const consoleService: Console.Console = {
    ...console,
    log: (...args: unknown[]) => { stdout.push(args.map(String).join(" ") + "\n"); },
    error: (...args: unknown[]) => { stderr.push(args.map(String).join(" ") + "\n"); },
  };
  const layer = Layer.mergeAll(
    NodeServices.layer, unusedApple, readyManagedDeps,
    NodeHttpClient.layerUndici,
    ConfigProvider.layer(ConfigProvider.fromEnvRecord({ HOME: join(sessionsDir, "home"), LIVE_MINDMAP_CONFIG: join(sessionsDir, "absent.config.json"), LIVE_MINDMAP_JUDGE: "off", LIVE_MINDMAP_SESSIONS: sessionsDir, LIVE_MINDMAP_PORT: port })),
    Layer.succeed(Console.Console, consoleService),
    Layer.succeed(MapCapture, MapCapture.of({
      capture: (snapshot: Snapshot, path: string) => Effect.sync(() => {
        captures.push(snapshot);
        writeFileSync(path, "");
      }),
    })),
    Layer.succeed(ReviewBuild, ReviewBuild.of({ build: Effect.succeed("<!doctype html><html><body></body></html>") })),
    fakeAudioMix().layer,
    fakeScreenJpeg().layer,
  );
  return { layer, stdout, stderr, captures };
}

beforeEach(() => {
  external.openClaudeUpdater.mockReset();
  external.openListener.mockReset();
  external.openClaudeUpdater.mockReturnValue({ update: () => Effect.succeed({ ops: [] }), close: () => {} });
  external.openListener.mockImplementation(fakeListener().open);
});
afterEach(() => vi.restoreAllMocks());

describe("CLI の Effect 境界", () => {
  it.effect("ConfigProvider のポートへ start を送り、no-audio の省略は録音ありになる", () => Effect.gen(function* () {
    const dir = yield* directory;
    const server = yield* fakeServer({ status: 200, contentType: "application/json", body: JSON.stringify({ dir: join(dir, "run") }) });
    const deps = dependencies(dir, String(server.port));
    yield* runCli(["start", "--app", "us.zoom.xos"]).pipe(Effect.provide(deps.layer));

    expect(server.requests).toHaveLength(1);
    const [request] = server.requests;
    expect(`http://127.0.0.1:${server.port}${request!.url}`).toBe(`http://127.0.0.1:${server.port}/session/start`);
    expect(request!.method).toBe("POST");
    expect(JSON.parse(request!.body)).toEqual({ app: "us.zoom.xos", audio: true, screen: true, model: defaultClaude });
    expect(deps.stdout.join("")).toBe(join(dir, "run") + "\n");
  }));

  it.effect("--no-screen を付けると開始の本文は screen: false になり、録音の指定とは独立している", () => Effect.gen(function* () {
    const dir = yield* directory;
    const server = yield* fakeServer({ status: 200, contentType: "application/json", body: JSON.stringify({ dir: join(dir, "run") }) });
    const deps = dependencies(dir, String(server.port));
    yield* runCli(["start", "--app", "us.zoom.xos", "--no-screen"]).pipe(Effect.provide(deps.layer));
    yield* runCli(["start", "--app", "us.zoom.xos", "--no-screen", "--no-audio"]).pipe(Effect.provide(deps.layer));

    expect(server.requests).toHaveLength(2);
    expect(JSON.parse(server.requests[0]!.body)).toEqual({ app: "us.zoom.xos", audio: true, screen: false, model: defaultClaude });
    expect(JSON.parse(server.requests[1]!.body)).toEqual({ app: "us.zoom.xos", audio: false, screen: false, model: defaultClaude });
  }));

  it.effect("solo は --app なしで start の route へ { solo: true } を送り、app と screen を含めず、フォルダを出す", () => Effect.gen(function* () {
    const dir = yield* directory;
    const server = yield* fakeServer({ status: 200, contentType: "application/json", body: JSON.stringify({ dir: join(dir, "run") }) });
    const deps = dependencies(dir, String(server.port));
    yield* runCli(["solo"]).pipe(Effect.provide(deps.layer));

    expect(server.requests).toHaveLength(1);
    const [request] = server.requests;
    expect(`${request!.method} ${request!.url}`).toBe("POST /session/start");
    expect(JSON.parse(request!.body)).toEqual({ solo: true, audio: true, model: defaultClaude });
    expect(deps.stdout.join("")).toBe(join(dir, "run") + "\n");
  }));

  it.effect("solo の --title と --no-audio は本文に反映される", () => Effect.gen(function* () {
    const dir = yield* directory;
    const server = yield* fakeServer({ status: 200, contentType: "application/json", body: JSON.stringify({ dir: join(dir, "run") }) });
    const deps = dependencies(dir, String(server.port));
    yield* runCli(["solo", "--title", "壁打ち", "--no-audio"]).pipe(Effect.provide(deps.layer));

    expect(JSON.parse(server.requests[0]!.body)).toEqual({ solo: true, title: "壁打ち", audio: false, model: defaultClaude });
  }));

  it.effect("solo は --app と --no-screen を受け付けない（会議アプリも共有画面もないため）", () => Effect.gen(function* () {
    const dir = yield* directory;
    const server = yield* fakeServer({ status: 200, contentType: "application/json", body: JSON.stringify({ dir: join(dir, "run") }) });
    const deps = dependencies(dir, String(server.port));
    for (const argv of [["solo", "--app", "us.zoom.xos"], ["solo", "--no-screen"]]) {
      const failure = yield* runCli(argv).pipe(Effect.provide(deps.layer), Effect.flip);
      expect(failure).toBeDefined();
    }
    expect(server.requests).toEqual([]);
  }));

  it.effect("start は solo を足さず、従来どおり --app 必須で { app, audio, screen, model } を送る", () => Effect.gen(function* () {
    const dir = yield* directory;
    const server = yield* fakeServer({ status: 200, contentType: "application/json", body: JSON.stringify({ dir: join(dir, "run") }) });
    const deps = dependencies(dir, String(server.port));
    const failure = yield* runCli(["start"]).pipe(Effect.provide(deps.layer), Effect.flip);
    expect(failure).toBeDefined();
    expect(server.requests).toEqual([]);
    yield* runCli(["start", "--app", "us.zoom.xos"]).pipe(Effect.provide(deps.layer));
    expect(JSON.parse(server.requests[0]!.body)).not.toHaveProperty("solo");
  }));

  it.effect("2xx 以外の応答は、本文の error をそのまま ServerFailed の 1 行にする", () => Effect.gen(function* () {
    const dir = yield* directory;
    const server = yield* fakeServer({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "すでに録音中です" }) });
    const deps = dependencies(dir, String(server.port));
    const failure = yield* runCli(["stop"]).pipe(Effect.provide(deps.layer), Effect.flip);

    expect(failure).toMatchObject({ _tag: "ServerFailed", message: "すでに録音中です" });
    expect(server.requests.map((request) => `${request.method} ${request.url}`)).toEqual(["POST /session/stop"]);
  }));

  it.effect("2xx 以外で本文が JSON でなくても、状態コードから ServerFailed の 1 行を作る", () => Effect.gen(function* () {
    const dir = yield* directory;
    const server = yield* fakeServer({ status: 500, contentType: "text/plain", body: "boom" });
    const deps = dependencies(dir, String(server.port));
    const failure = yield* runCli(["stop"]).pipe(Effect.provide(deps.layer), Effect.flip);

    expect(failure).toMatchObject({ _tag: "ServerFailed", message: "サーバーがエラーを返しました: 500" });
  }));

  it.effect("2xx 以外で error の無い JSON でも、状態コードから ServerFailed の 1 行を作る", () => Effect.gen(function* () {
    const dir = yield* directory;
    const server = yield* fakeServer({ status: 503, contentType: "application/json", body: "{}" });
    const deps = dependencies(dir, String(server.port));
    const failure = yield* runCli(["status"]).pipe(Effect.provide(deps.layer), Effect.flip);

    expect(failure).toMatchObject({ _tag: "ServerFailed", message: "サーバーがエラーを返しました: 503" });
  }));

  for (const [label, body] of [["JSON でない本文", "not json"], ["空本文", ""]] as const) {
    it.effect(`2xx で ${label} のとき、apps は「サーバーの応答が読めません: 」の ServerFailed で失敗する`, () => Effect.gen(function* () {
      const dir = yield* directory;
      const server = yield* fakeServer({ status: 200, contentType: "text/plain", body });
      const deps = dependencies(dir, String(server.port));
      const failure = yield* runCli(["apps"]).pipe(Effect.provide(deps.layer), Effect.flip);

      expect(failure).toMatchObject({ _tag: "ServerFailed" });
      expect((failure as { message: string }).message.startsWith("サーバーの応答が読めません: ")).toBe(true);
      expect(deps.stdout).toEqual([]);
    }));
  }

  it.effect("2xx で JSON の null のとき、apps は null をそのまま出して成功する", () => Effect.gen(function* () {
    const dir = yield* directory;
    const server = yield* fakeServer({ status: 200, contentType: "application/json", body: "null" });
    const deps = dependencies(dir, String(server.port));
    yield* runCli(["apps"]).pipe(Effect.provide(deps.layer));

    expect(deps.stdout.join("")).toBe("null\n");
  }));

  it.effect("2xx で JSON でない本文の start は、「サーバーの応答が読めません: 」の ServerFailed になる", () => Effect.gen(function* () {
    const dir = yield* directory;
    const server = yield* fakeServer({ status: 200, contentType: "text/plain", body: "not json" });
    const failure = yield* runCli(["start", "--app", "us.zoom.xos"]).pipe(Effect.provide(dependencies(dir, String(server.port)).layer), Effect.flip);

    expect(failure).toMatchObject({ _tag: "ServerFailed" });
    expect((failure as { message: string }).message.startsWith("サーバーの応答が読めません: ")).toBe(true);
  }));

  it.effect("Console と ConfigProvider を提供した export は余分なデータも改行も保持する", () => Effect.gen(function* () {
    const dir = yield* directory;
    const latest = join(dir, "run");
    mkdirSync(latest);
    const exported = { root: { id: "root", kind: "会議", text: "定例", evidence: [], children: [] }, measurement: { seconds: 42 } };
    writeFileSync(join(latest, "export.json"), JSON.stringify(exported));
    const deps = dependencies(dir);
    yield* runCli(["export", "--format", "json"]).pipe(Effect.provide(deps.layer));

    expect(deps.stdout.join("")).toBe(JSON.stringify(exported, null, 2) + "\n");
    expect(deps.stderr).toEqual([]);
  }));

  it.effect.each([
    { name: "JSON 構文", text: "{ not json" },
    { name: "必須キー", text: JSON.stringify({ TODO: [] }) },
    { name: "keywords", text: JSON.stringify({ 決定: [{ from: 1, to: 2, keywords: [] }], TODO: [] }) },
  ])("不正 truth（$name）は defect や CliError ではなくタグ付き失敗として返る", ({ text }) => Effect.gen(function* () {
    const dir = yield* directory;
    const truth = join(dir, "bad.truth.json");
    writeFileSync(truth, text);
    writeFileSync(join(dir, "export.json"), JSON.stringify({ root: { id: "root", kind: "会議", text: "定例", evidence: [], children: [] } }));
    const deps = dependencies(dir);
    const result = yield* Effect.result(runCli(["eval", "--truth", truth, dir]).pipe(Effect.provide(deps.layer)));

    expect(Result.isFailure(result)).toBe(true);
    if (Result.isSuccess(result)) return;
    expect(Predicate.hasProperty(result.failure, "_tag")).toBe(true);
    if (!Predicate.hasProperty(result.failure, "_tag")) return;
    expect(typeof result.failure._tag).toBe("string");
    expect(CliError.isCliError(result.failure)).toBe(false);
    expect(deps.stdout).toEqual([]);
    expect(deps.stderr).toEqual([]);
  }));

  it.effect("truth の省略された text を正規化し、keywords と時刻を評価へ渡す", () => Effect.gen(function* () {
    const dir = yield* directory;
    const truth = join(dir, "valid.truth.json");
    writeFileSync(truth, JSON.stringify({ 決定: [], TODO: [{ from: 1, to: 2, keywords: [["求人", "採用"]] }] }));
    writeFileSync(join(dir, "export.json"), JSON.stringify({
      root: { id: "root", kind: "会議", text: "定例", evidence: [], children: [
        { id: "n1", kind: "TODO", text: "採用を進める", evidence: [{ id: "r1", track: "相手", start: 1, end: 2, text: "採用" }], children: [] },
      ] },
    }));
    const deps = dependencies(dir);
    yield* runCli(["eval", "--truth", truth, dir]).pipe(Effect.provide(deps.layer));
    const lines = deps.stdout.join("").trimEnd().split("\n");
    const headers = lines[0]!.split("|").map((cell) => cell.trim());
    const row = lines.at(-1)!.split("|").map((cell) => cell.trim());
    expect(["決定の再現率", "TODO の再現率", "決定の種別違い", "TODO の種別違い"].map((header) => row[headers.indexOf(header)]))
      .toEqual(["0/0", "1/1 (100%)", "0", "0"]);
    expect(deps.stderr).toEqual([]);
  }));

  it.effect("updater の取得後に配信開始が失敗しても、取得した updater を一度だけ解放する", () => Effect.gen(function* () {
    const dir = yield* directory;
    const deps = dependencies(dir);
    const close = vi.fn();
    external.openClaudeUpdater.mockReturnValue({ update: () => Effect.succeed({ ops: [] }), close });
    external.openListener.mockReturnValue(Effect.fail(new HttpServerError.ServeError({ cause: new Error("配信開始に失敗") })));
    const result = yield* Effect.result(runCli(["play", fixture]).pipe(Effect.provide(deps.layer)));

    expect(external.openClaudeUpdater).toHaveBeenCalledTimes(1);
    expect(external.openListener).toHaveBeenCalledTimes(1);
    expect(Result.isFailure(result)).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    expect(deps.captures).toEqual([]);
  }));

  it.effect("失敗した更新は記録して公開せず、次の成功と最終撮影まで updater を保持する", () => Effect.gen(function* () {
    const dir = yield* directory;
    const deps = dependencies(dir);
    const close = vi.fn(() => { expect(deps.captures).toHaveLength(1); });
    const update = vi.fn((_input: DiffInput) => Effect.suspend(() => {
      expect(close).not.toHaveBeenCalled();
      return update.mock.calls.length === 1
        ? Effect.fail({ _tag: "FakeUpdateFailed", message: "更新に失敗" })
        : Effect.succeed({ ops: [] as Op[] });
    }));
    external.openClaudeUpdater.mockReturnValue({ update, close });
    const { open, published } = fakeListener();
    external.openListener.mockImplementation(open);
    yield* runCli(["play", fixture]).pipe(Effect.provide(deps.layer));

    expect(update).toHaveBeenCalledTimes(3);
    expect(published.map((snapshot) => snapshot.round)).toEqual([0, 1, 2]);
    expect(deps.captures.map((snapshot) => snapshot.round)).toEqual([2]);
    expect(close).toHaveBeenCalledTimes(1);
    const log = readFileSync(join(deps.stdout.join("").split("\n")[0]!, "..", "log.jsonl"), "utf8");
    expect(log).toContain("更新に失敗");
  }));

  it.effect("realtime は再生間隔だけを TestClock で待ち、発言は届いた時点ですぐ差分更新へ渡る", () => Effect.gen(function* () {
    const dir = yield* directory;
    const deps = dependencies(dir);
    const root = yield* Deferred.make<void>();
    const reflected = yield* Deferred.make<void>();
    const calls: string[][] = [];
    external.openListener.mockImplementation(fakeListener((snapshot) => {
      if (snapshot.round === 0) Deferred.doneUnsafe(root, Effect.void);
    }).open);
    external.openClaudeUpdater.mockReturnValue({
      update: (input: DiffInput) => Effect.sync(() => {
        calls.push(input.fresh.map((remark) => remark.id));
        Deferred.doneUnsafe(reflected, Effect.void);
        return { ops: [] };
      }),
      close: () => {},
    });
    const pending: number[] = [];
    const tracked = yield* TestClock.testClockWith((testClock) => Effect.succeed(trackedClock(testClock, pending)));
    const fiber = yield* runCli(["play", fixture, "--realtime"]).pipe(Effect.provide(deps.layer), Effect.provideService(Clock.Clock, tracked), Effect.forkChild);
    yield* Deferred.await(root);
    yield* sleepsRegistered(pending, [9800]);
    expect(calls).toEqual([]);
    yield* TestClock.adjust(9800);
    yield* Deferred.await(reflected);
    expect(calls).toEqual([["r1"]]);
    yield* sleepsRegistered(pending, [9400]);
    yield* TestClock.adjust(9400);
    yield* sleepsRegistered(pending, [8800]);
    yield* TestClock.adjust(8800);
    yield* Fiber.join(fiber);
    expect(calls).toEqual([["r1"], ["r2"], ["r3"]]);
    expect(deps.captures).toHaveLength(1);
  }));
});
