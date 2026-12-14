import { StartupChecks } from "../src/startupChecks.ts";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { NodeHttpClient, NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Console, Context, Deferred, Duration, Effect, Fiber, Layer, Predicate, Queue, Result, Stream, type Cause } from "effect";
import { CliError } from "effect/cli";
import { HttpClient, HttpClientResponse, HttpServer } from "effect/http";
import { afterEach, beforeEach, vi } from "vitest";
import { CaptureFailed, MapCapture } from "../src/capture.ts";
import { runCli } from "../src/cli.ts";
import { DiffUpdater, REVIEW_LOG_ELEMENT_ID } from "../src/core/index.ts";
import { ReviewBuild, ReviewPageFailed } from "../src/review.ts";
import type { DiffInput, Op, Snapshot, SupplementInput } from "../src/core/index.ts";
import { fakeListener } from "./fakeListener.ts";
import { embeddedAudio, fakeAudioMix, FAKE_MIX_BYTES } from "./fixtures/audioMix.ts";
import { fakeScreenJpeg } from "./fixtures/screenJpeg.ts";
import { CHATGPT_MODEL, chatgptAuthPath, chatgptCredentials, classification, completedSse, fakeChatgptHttp, jsonRequestBody } from "./fixtures/chatgpt.ts";
import { fakeChatgptOAuth, type InvalidOAuth } from "./fixtures/chatgptOAuth.ts";
import { planLayer } from "../src/updatePlan.ts";
import { ChatgptEndpoints } from "../src/chatgptAuth.ts";
import { Helpers, type HelperLaunchOptions, type HelperExitInfo } from "../src/helpers.ts";
import { SessionSinks } from "../src/sessionSinks.ts";
import type { ViewerFrame } from "../src/viewers.ts";
import { MODEL_TRANSFER_HEADER, modelTransferTokenPath } from "../src/modelTransferToken.ts";
import { vocabularyPoolPath } from "../src/vocabularyPool.ts";
import { startedServer } from "./fixtures/startedServer.ts";
import { ManagedDeps } from "../src/managedDeps.ts";
import claudeManifest from "../managed-deps/claude/package.json" with { type: "json" };
import chromiumManifest from "../managed-deps/chromium/package.json" with { type: "json" };
import { readyManagedDeps } from "./fixtures/readyManagedDeps.ts";
import { helperChecks } from "./fixtures/helperCheck.ts";
import { fakeExportServices } from "./fixtures/exportServices.ts";
import { fakeReadings, type FakeReadings } from "./fixtures/readings.ts";
import { AppleIntelligence } from "../src/appleIntelligence.ts";
import { portOf } from "../src/httpServing.ts";

const external = vi.hoisted(() => ({
  openClaudeUpdater: vi.fn(),
  openListener: vi.fn(),
  realHttp: { current: null as null | typeof import("../src/http.ts") },
}));
vi.mock("../src/claude.ts", async () => (await import("./fixtures/claudeModule.ts")).fakeClaudeModule(() => external.openClaudeUpdater()));
vi.mock("../src/http.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/http.ts")>();
  external.realHttp.current = actual;
  return { ...actual, openListener: external.openListener };
});

const fixture = join(import.meta.dirname, "fixtures/short.transcript.json");

const script: Op[][] = [
  [{ op: "add", ref: "t1", parent: "root", kind: "議題", text: "採用", evidence: ["r1"] }],
  [{ op: "add", ref: "t2", parent: "n1", kind: "論点", text: "面接は何回か", evidence: ["r2"] }],
  [{ op: "add", ref: "t3", parent: "n2", kind: "決定", text: "2 回にする", evidence: ["r3"] }],
];

const temporaryDirectory = Effect.acquireRelease(
  Effect.tryPromise(() => mkdtemp(join(tmpdir(), "live-mindmap-"))),
  (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
);

function dependencies(sessionsDir: string, port = "0", modelEnv: Record<string, string> = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const captures: Snapshot[] = [];
  const captureFailure = { error: null as CaptureFailed | null };
  const reviewFailure = { error: null as ReviewPageFailed | null };
  const mix = fakeAudioMix();
  const consoleService: Console.Console = {
    ...console,
    log: (...args: unknown[]) => { stdout.push(args.map(String).join(" ") + "\n"); },
    error: (...args: unknown[]) => { stderr.push(args.map(String).join(" ") + "\n"); },
  };
  const layer = Layer.mergeAll(
    NodeServices.layer,
    readyManagedDeps,
    NodeHttpClient.layerUndici,
    Layer.succeed(AppleIntelligence, AppleIntelligence.of({
      availability: Effect.succeed({ osVersion: "27.0", availability: { status: "unavailable", reason: "modelNotReady" } }),
      launch: Effect.die("このテストでは推論子を起動できません"),
    })),
    ConfigProvider.layer(ConfigProvider.fromEnvRecord({
      HOME: join(sessionsDir, "home"), LIVE_MINDMAP_CONFIG: join(sessionsDir, "absent.config.json"), LIVE_MINDMAP_JUDGE: "off",
      LIVE_MINDMAP_SESSIONS: sessionsDir, LIVE_MINDMAP_PORT: port, ...modelEnv,
    })),
    Layer.succeed(Console.Console, consoleService),
    Layer.succeed(MapCapture, MapCapture.of({
      capture: (snapshot: Snapshot, path: string) =>
        captureFailure.error
          ? Effect.fail(captureFailure.error)
          : Effect.sync(() => {
            captures.push(snapshot);
            writeFileSync(path, "");
          }),
    })),
    Layer.succeed(ReviewBuild, ReviewBuild.of({
      build: Effect.suspend(() => reviewFailure.error ? Effect.fail(reviewFailure.error) : Effect.succeed("<!doctype html><html><body></body></html>")),
    })),
    mix.layer,
    fakeScreenJpeg().layer,
  );
  return { layer, stdout, stderr, captures, captureFailure, reviewFailure, mix };
}

function scripted(ops: Op[][] = script) {
  const calls: DiffInput[] = [];
  const close = vi.fn();
  external.openClaudeUpdater.mockReturnValue({
    update: (input: DiffInput) => Effect.sync(() => {
      calls.push(input);
      return { ops: ops[calls.length - 1] ?? [] };
    }),
    close,
  });
  return { calls, close };
}

beforeEach(() => {
  external.openClaudeUpdater.mockReset();
  external.openListener.mockReset();
  scripted();
  external.openListener.mockImplementation(fakeListener().open);
});
afterEach(() => vi.restoreAllMocks());

const chatgptRun = (argv: string[], deps: ReturnType<typeof dependencies>, oauth: Effect.Success<ReturnType<typeof fakeChatgptOAuth>>) => runCli(argv).pipe(
  Effect.provideService(HttpClient.HttpClient, oauth.client), Effect.provide(oauth.browser), Effect.provide(deps.layer),
);

describe("ChatGPT の CLI（Issue #669）", () => {
  it.effect("playの指定429は画面へ一時停止を通知し、終了で解除する。同じモデルを選択したまま発言を保存する", () => Effect.gen(function* () {
    const root = yield* temporaryDirectory;
    const config = join(root, "models.json");
    const deps = dependencies(root, "0", { LIVE_MINDMAP_CONFIG: config });
    writeFileSync(config, JSON.stringify({ default: CHATGPT_MODEL.name, models: { [CHATGPT_MODEL.name]: { route: "chatgpt", model: CHATGPT_MODEL.model } } }));
    const path = chatgptAuthPath(join(root, "home"));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(chatgptCredentials(3_600_000)));
    const http = fakeChatgptHttp((_request, call) => call === 1
      ? new Response(completedSse(classification([{ 種類: "なし" }])))
      : new Response(JSON.stringify({ error: { code: "subscription_sharing_usage_limit_exceeded" } }), { status: 429 }));
    const listener = fakeListener();
    external.openListener.mockImplementation(listener.open);
    yield* runCli(["play", fixture]).pipe(
      Effect.provideService(HttpClient.HttpClient, http.client), Effect.provide(deps.layer),
    );
    expect(listener.diffUpdates.map((f) => f.state)).toEqual([{ status: "running" }, { status: "paused", reason: "ChatGPT の利用上限" }, null]);
    expect(http.requests).toHaveLength(2);
    expect(http.requests.map((r) => jsonRequestBody(r).model)).toEqual([CHATGPT_MODEL.model, CHATGPT_MODEL.model]);
    expect(external.openClaudeUpdater).not.toHaveBeenCalled();
    const log = readFileSync(join(dirname(deps.stdout.join("").trim().split("\n")[0]!), "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { type: string });
    expect(log.filter((e) => e.type === "remark")).toHaveLength(3);
    expect(log.filter((e) => e.type === "diff")).toEqual([]);
  }));
  it.live("C01: login は動的登録・PKCE・署名付き ID トークンで保存し、logout はトークンを削除する", () => Effect.gen(function* () {
    const root = yield* temporaryDirectory;
    const sessions = join(root, "sessions");
    const deps = dependencies(sessions);
    const oauth = yield* fakeChatgptOAuth({}).pipe(Effect.provide(NodeHttpClient.layerFetch));
    const path = chatgptAuthPath(join(sessions, "home"));
    yield* chatgptRun(["login", "chatgpt"], deps, oauth);
    expect(oauth.authorizations).toHaveLength(1);
    const query = oauth.authorizations[0]!.searchParams;
    expect(query.get("client_id")).toBe("dynamic_agent_client");
    expect(query.get("code_challenge_method")).toBe("S256");
    expect(query.get("state")).toBeTruthy();
    expect(query.get("nonce")).toBeTruthy();
    expect(query.get("ext_agent_host_id")).toBeTruthy();
    expect(query.get("scope")!.split(" ")).toEqual(expect.arrayContaining(["openid", "profile", "email", "offline_access", "resource.invoke", "chatgpt.tokens.use.direct"]));
    expect(new URL(query.get("redirect_uri")!).hostname).toBe("127.0.0.1");
    expect(oauth.browserCommands).toHaveLength(1);
    expect(oauth.checks).toEqual([true]);
    expect(existsSync(path)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const saved = readFileSync(path, "utf8");
    expect(saved).toContain("synthetic-access");
    expect(saved).toContain("synthetic-refresh");
    for (const line of [...deps.stdout, ...deps.stderr]) for (const secret of ["synthetic-code", "synthetic-access", "synthetic-refresh"]) expect(line).not.toContain(secret);
    yield* chatgptRun(["logout", "chatgpt"], deps, oauth);
    expect(existsSync(path)).toBe(false);
    yield* chatgptRun(["login", "chatgpt"], deps, oauth);
    expect(oauth.authorizations).toHaveLength(2);
    expect(oauth.authorizations[1]!.searchParams.get("ext_agent_host_id")).toBe(query.get("ext_agent_host_id"));
  }));

  it.live.each<InvalidOAuth>(["state", "signature", "issuer", "audience", "nonce", "expired"])("C01: 不正な %s を保存しない", (invalid) => Effect.gen(function* () {
    const root = yield* temporaryDirectory;
    const sessions = join(root, "sessions");
    const deps = dependencies(sessions);
    const oauth = yield* fakeChatgptOAuth({ invalid }).pipe(Effect.provide(NodeHttpClient.layerFetch));
    const result = yield* Effect.result(chatgptRun(["login", "chatgpt"], deps, oauth));
    expect(oauth.authorizations).toHaveLength(1);
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isSuccess(result)) throw new Error("不正な OAuth 結果が受理されました");
    expect(CliError.isCliError(result.failure)).toBe(false);
    expect(oauth.exchanges).toHaveLength(invalid === "state" ? 0 : 1);
    expect(existsSync(chatgptAuthPath(join(sessions, "home")))).toBe(false);
    const callback = oauth.authorizations[0]!.searchParams.get("redirect_uri")!;
    const closed = yield* Effect.result(Effect.tryPromise(() => fetch(callback, { signal: AbortSignal.timeout(1000) })));
    expect(Result.isFailure(closed)).toBe(true);
  }));

  it.live("C01: サインイン待ちを中断するとループバックを閉じ、資格情報を保存しない", () => Effect.gen(function* () {
    const root = yield* temporaryDirectory;
    const sessions = join(root, "sessions");
    const deps = dependencies(sessions);
    const oauth = yield* fakeChatgptOAuth({ holdCallback: true }).pipe(Effect.provide(NodeHttpClient.layerFetch));
    const login = yield* chatgptRun(["login", "chatgpt"], deps, oauth).pipe(Effect.forkChild);
    yield* Effect.promise(() => vi.waitFor(() => expect(oauth.authorizations).toHaveLength(1)));
    yield* Fiber.interrupt(login);
    expect(oauth.exchanges).toEqual([]);
    expect(existsSync(chatgptAuthPath(join(sessions, "home")))).toBe(false);
    const callback = oauth.authorizations[0]!.searchParams.get("redirect_uri")!;
    const closed = yield* Effect.result(Effect.tryPromise(() => fetch(callback, { signal: AbortSignal.timeout(1000) })));
    expect(Result.isFailure(closed)).toBe(true);
  }));

  it.live("C01: 認可結果の受信期限を過ぎたら待受けを閉じ、資格情報を保存しない", () => Effect.gen(function* () {
    const root = yield* temporaryDirectory;
    const sessions = join(root, "sessions");
    const deps = dependencies(sessions);
    const oauth = yield* fakeChatgptOAuth({ holdCallback: true }).pipe(Effect.provide(NodeHttpClient.layerFetch));
    const result = yield* Effect.result(chatgptRun(["login", "chatgpt"], deps, oauth).pipe(
      Effect.provideService(ChatgptEndpoints, { ...ChatgptEndpoints.defaultValue(), loginTimeout: Duration.millis(20) }),
    ));
    expect(oauth.authorizations).toHaveLength(1);
    expect(Result.isFailure(result)).toBe(true);
    expect(oauth.exchanges).toEqual([]);
    expect(existsSync(chatgptAuthPath(join(sessions, "home")))).toBe(false);
    const callback = oauth.authorizations[0]!.searchParams.get("redirect_uri")!;
    expect(Result.isFailure(yield* Effect.result(Effect.tryPromise(() => fetch(callback, { signal: AbortSignal.timeout(1000) }))))).toBe(true);
  }));

  it.live("C01・C03・C04・invModelFixed: login → play がマップ・根拠・開始ログへ届き、同じ再生中の設定変更でモデルが変わらない", () => Effect.gen(function* () {
    const root = yield* temporaryDirectory;
    const sessions = join(root, "sessions");
    const config = join(root, "config.json");
    writeFileSync(config, JSON.stringify({ models: { subscription: CHATGPT_MODEL_DEFINITION } }));
    let changed = false;
    const oauth = yield* fakeChatgptOAuth({ afterResponse: (call) => {
      if (call !== 2) return;
      writeFileSync(config, JSON.stringify({ models: { subscription: { route: "chatgpt", model: "replacement-model", images: false } } }));
      changed = true;
    } }).pipe(Effect.provide(NodeHttpClient.layerFetch));
    const deps = dependencies(sessions, "0", { LIVE_MINDMAP_CONFIG: config });
    yield* chatgptRun(["login", "chatgpt"], deps, oauth);
    deps.stdout.length = 0;
    deps.stderr.length = 0;
    yield* chatgptRun(["play", fixture, "--model", "subscription"], deps, oauth);
    expect(deps.stderr.join("")).toBe("補足なしで始めます\n");
    const dir = dirname(deps.stdout.join("").trim().split("\n")[0]!);
    const exported = JSON.parse(readFileSync(join(dir, "map.json"), "utf8")) as { root: { children: { kind: string; evidence: { id: string }[]; children: { evidence: { id: string }[] }[] }[] } };
    expect(changed).toBe(true);
    expect(oauth.responses.length).toBeGreaterThan(2);
    expect(oauth.responses.map((r) => r.body.model)).toEqual(oauth.responses.map(() => CHATGPT_MODEL.model));
    expect(oauth.responses.every((r) => r.authorization === "Bearer synthetic-access")).toBe(true);
    expect(exported.root.children.length).toBeGreaterThan(0);
    const evidence = exported.root.children.flatMap((n) => [...n.evidence, ...n.children.flatMap((c) => c.evidence)]);
    expect([...new Set(evidence.map((r) => r.id))].sort()).toEqual(["r1", "r2", "r3"]);
    const events = readFileSync(join(dir, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(events[0]).toMatchObject({ type: "start", model: { name: "subscription", route: "chatgpt", local: false } });
    const diffs = events.filter((event) => event.type === "diff");
    expect(diffs.length).toBeGreaterThan(0);
    expect(diffs.every((event) => event.error === undefined && event.dropped.length === 0)).toBe(true);
    expect(readFileSync(join(dir, "map.md"), "utf8")).toContain("採用の進め方");
    expect(external.openClaudeUpdater).not.toHaveBeenCalled();
  }));

  it.live.each([
    { condition: "未サインイン", reason: /サインイン.*(してい|ありません|必要)|未.*サインイン/ },
    { condition: "更新不能の期限切れ", reason: /期限|トークン.*(切れ|更新)|再.*サインイン/ },
    { condition: "対象外プラン", reason: /Plus|Pro|プラン|対象外|利用資格/ },
  ])("invChatgptNeedsSignIn・invRefusedIsInert: start は $condition を2行で拒否し、認証後は同じ入口で開始する", ({ condition, reason }) => Effect.gen(function* () {
    const root = yield* temporaryDirectory;
    const sessions = join(root, "sessions");
    const home = join(root, "home");
    const config = join(root, "config.json");
    writeFileSync(config, JSON.stringify({ models: { subscription: CHATGPT_MODEL_DEFINITION } }));
    const oauth = yield* fakeChatgptOAuth({}).pipe(Effect.provide(NodeHttpClient.layerFetch));
    const authPath = chatgptAuthPath(home);
    if (condition !== "未サインイン") {
      mkdirSync(dirname(authPath), { recursive: true });
      writeFileSync(authPath, JSON.stringify(chatgptCredentials(condition === "更新不能の期限切れ" ? 0 : Date.now() + 3_600_000)), { mode: 0o600 });
    }
    oauth.control.refreshExpired = condition === "更新不能の期限切れ";
    oauth.control.ineligible = condition === "対象外プラン";
    const launches: HelperLaunchOptions[] = [];
    const helpers = Layer.succeed(Helpers, Helpers.of({ ...helperChecks(), apps: Effect.succeed([]), launch: (args) => Effect.gen(function* () {
      launches.push(args);
      const queue = yield* Queue.make<string, Cause.Done>();
      const exited = yield* Deferred.make<HelperExitInfo>();
      const stop = Effect.asVoid(Effect.andThen(Queue.end(queue), Deferred.succeed(exited, { code: null, signal: "SIGTERM" })));
      yield* Effect.addFinalizer(() => stop);
      return { events: Stream.fromQueue(queue) as Stream.Stream<string>, stop, exit: Deferred.await(exited), stderrTail: Effect.succeed([]), send: () => Effect.void };
    }) }));
    const deps = dependencies(sessions, "0", { HOME: home, LIVE_MINDMAP_CONFIG: config });
    const preparation = Layer.mergeAll(deps.layer, Layer.succeed(HttpClient.HttpClient, oauth.client));
    const server = yield* startedServer({ port: 0, sessionsDir: sessions }, {
      helpers, managedDeps: readyManagedDeps,
      sessionSinks: SessionSinks.layer.pipe(Layer.provide(Layer.mergeAll(preparation, fakeReadings().layer))), startupChecks: StartupChecks.layer({ prepareUpdater: planLayer }).pipe(Layer.provide(Layer.mergeAll(preparation, fakeReadings().layer))),
    });
    const snapshots: Snapshot[] = [];
    yield* Effect.acquireRelease(Effect.tryPromise(() => new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
      socket.addEventListener("message", (event) => { const frame = JSON.parse(String(event.data)); if (frame.type === "snapshot") snapshots.push(frame.snapshot); });
      socket.addEventListener("open", () => resolve(socket), { once: true });
      socket.addEventListener("error", reject, { once: true });
    })), (socket) => Effect.sync(() => socket.close()));
    const denied = yield* Effect.tryPromise(() => fetch(`http://127.0.0.1:${server.port}/session/start`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ app: "us.zoom.xos", audio: false, screen: false, model: CHATGPT_MODEL }),
    }));
    expect(denied.status).toBe(403);
    expect(oauth.responses).toEqual([]);
    const cliDeps = dependencies(sessions, String(server.port), { HOME: home, LIVE_MINDMAP_CONFIG: config });
    const result = yield* Effect.result(chatgptRun(["start", "--app", "us.zoom.xos", "--no-audio", "--no-screen", "--model", "subscription"], cliDeps, oauth));
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isSuccess(result)) throw new Error("利用不能な ChatGPT で開始しました");
    const lines = String(result.failure).split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(reason);
    expect(lines[1]).toContain("live-mindmap login chatgpt");
    expect(launches).toEqual([]);
    expect(existsSync(sessions)).toBe(false);
    expect(snapshots).toEqual([]);
    expect(oauth.browserCommands).toEqual([]);
    expect(cliDeps.stdout).toEqual([]);
    if (condition === "更新不能の期限切れ") expect(oauth.exchanges).toHaveLength(1);
    if (condition === "対象外プラン") expect(oauth.responses).toHaveLength(1);
    oauth.control.refreshExpired = false;
    oauth.control.ineligible = false;
    yield* chatgptRun(["login", "chatgpt"], cliDeps, oauth);
    yield* chatgptRun(["start", "--app", "us.zoom.xos", "--no-audio", "--no-screen", "--model", "subscription"], cliDeps, oauth);
    expect(launches).toHaveLength(1);
    expect(readdirSync(sessions)).toEqual(expect.arrayContaining([expect.any(String)]));
    yield* Effect.promise(() => vi.waitFor(() => expect(snapshots).toHaveLength(1)));
    yield* chatgptRun(["stop"], cliDeps, oauth);
    yield* server.close;
  }));
});

const CHATGPT_MODEL_DEFINITION = { route: "chatgpt", model: CHATGPT_MODEL.model, images: false };

describe("ヘルパーの開始前の確かめ（Issue #709）", () => {
  const resource = Effect.fnUntraced(function* (microphone: "authorized" | "denied" | "notDetermined", screenCapture: boolean, managedDeps = readyManagedDeps, readings: FakeReadings = fakeReadings()) {
    const root = yield* temporaryDirectory;
    const sessionsDir = join(root, "sessions");
    const checks: boolean[] = [];
    const launches: HelperLaunchOptions[] = [];
    const speechJa = { status: "installed" as const, installedLocales: ["ja-JP"] };
    const service = {
      apps: Effect.succeed([]),
      check: ({ screen }: { readonly screen: boolean }) => Effect.sync(() => { checks.push(screen); return { microphone, ...(screen ? { screenCapture } : {}), speechJa }; }),
      creationDate: () => Effect.succeed(null),
      launch: (args: HelperLaunchOptions) => Effect.gen(function* () {
        launches.push(args);
        const queue = yield* Queue.make<string, Cause.Done>();
        const exited = yield* Deferred.make<HelperExitInfo>();
        const stop = Effect.asVoid(Effect.andThen(Queue.end(queue), Deferred.succeed(exited, { code: null, signal: "SIGTERM" })));
        yield* Effect.addFinalizer(() => stop);
        return { events: Stream.fromQueue(queue) as Stream.Stream<string>, stop, exit: Deferred.await(exited), stderrTail: Effect.succeed([]), send: () => Effect.void };
      }),
    };
    const server = yield* startedServer({ port: 0, sessionsDir }, {
      helpers: Layer.succeed(Helpers, Helpers.of({ ...service, installSpeechJa: Stream.die("このテストでは日本語モデルを導入しない") })),
      managedDeps,
      sessionSinks: SessionSinks.layer.pipe(Layer.provide(fakeExportServices({ readings }))), startupChecks: StartupChecks.layer({ prepareUpdater: () => Effect.succeed({ layer: Layer.succeed(DiffUpdater, DiffUpdater.of({
        update: () => Effect.succeed({ ops: [] }),
        katakana: (words) => Effect.succeed(words.filter((w) => w === "Zendesk").map((surface) => ({ surface, katakana: "ゼンデスク" }))),
      })) }) }).pipe(Layer.provide(fakeExportServices({ readings }))),
    });
    const deps = dependencies(sessionsDir, String(server.port));
    return { checks, launches, deps, sessionsDir };
  });

  it.live.each([
    { app: "com.google.Chrome", noScreen: false, browser: true },
    { app: "com.microsoft.edgemac", noScreen: false, browser: true },
    { app: "com.apple.Safari", noScreen: false, browser: true },
    { app: "company.thebrowser.Browser", noScreen: false, browser: true },
    { app: "com.brave.Browser", noScreen: false, browser: true },
    { app: "org.mozilla.firefox", noScreen: false, browser: true },
    { app: "com.google.Chrome", noScreen: true, browser: true },
    { app: "us.zoom.xos", noScreen: false, browser: false },
  ])("start の $app / noScreen:$noScreen はブラウザだけに別ウィンドウの案内を一行出し、stdout はフォルダだけに保つ", ({ app, noScreen, browser }) => Effect.gen(function* () {
    const r = yield* resource("authorized", true);
    yield* runCli(["start", "--app", app, "--no-audio", ...(noScreen ? ["--no-screen"] : [])]).pipe(Effect.provide(r.deps.layer));
    expect(r.launches).toHaveLength(1);
    expect(r.launches[0]).toMatchObject({ kind: "run", app });
    expect(r.launches[0]).toMatchObject({ screen: !noScreen });
    expect(r.deps.stdout).toHaveLength(1);
    const dir = r.deps.stdout[0]!.trim();
    expect(dirname(dir)).toBe(r.sessionsDir);
    expect(existsSync(join(dir, "log.jsonl"))).toBe(true);
    if (browser) {
      const lines = r.deps.stderr.join("").trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("マップ");
      expect(lines[0]).toContain("会議");
      expect(lines[0]).toContain("別のウィンドウ");
    } else {
      expect(r.deps.stderr).toEqual([]);
    }
  }).pipe(Effect.scoped));

  it.live("711-2: 必須 Claude と任意 Chromium の版違いを stderr に警告して開始する", () => Effect.gen(function* () {
    const service = {
      executable: () => Effect.die("実行ファイル取得は対象外"),
      check: () => Effect.succeed([
        { name: "chromium" as const, need: "optional" as const, state: "outdated" as const, version: "0.0.0" },
        { name: "claude" as const, need: "optional" as const, state: "outdated" as const, version: "0.0.1" },
      ]),
      load: () => Effect.die("偽 updater は SDK を読まない"),
      install: () => Stream.die("開始は導入しない"),
      update: () => Stream.die("開始は更新しない"),
    };
    const r = yield* resource("authorized", true, Layer.succeed(ManagedDeps, ManagedDeps.of(service)));
    yield* runCli(["start", "--app", "us.zoom.xos", "--no-audio"]).pipe(Effect.provide(r.deps.layer));
    expect(r.deps.stderr.join("").trim().split("\n").sort()).toEqual([
      `警告: chromium（Chromium、約 211MB） が版違いです（入っている版 0.0.0、固定版 ${chromiumManifest.dependencies["playwright-core"]}）。そろえるには: pnpm cli update chromium`,
      `警告: claude（Claude Agent SDK、約 224MB） が版違いです（入っている版 0.0.1、固定版 ${claudeManifest.dependencies["@anthropic-ai/claude-agent-sdk"]}）。そろえるには: pnpm cli update claude`,
    ].sort());
    expect(r.launches).toHaveLength(1);
    expect(existsSync(join(r.deps.stdout.join("").trim(), "log.jsonl"))).toBe(true);
  }).pipe(Effect.scoped));

  it.live.each([
    { argv: ["check"], microphone: "authorized", screenCapture: true, state: "ready", warnings: [] },
    { argv: ["check", "--for", "start"], microphone: "denied", screenCapture: false, state: "absent", warnings: ["マイクの許可がありません。自分の声が入りません", "画面収録の許可がありません。共有画面は読まず、音声だけで始めます"] },
    { argv: ["check"], microphone: "notDetermined", screenCapture: false, state: "absent", warnings: ["マイクの許可が未決定です。開始時に許可のダイアログが出ます", "画面収録の許可がありません。共有画面は読まず、音声だけで始めます"] },
  ] as const)("C5・C6: $argv は $microphone の許可をサーバーで確認して JSON に出す", ({ argv, microphone, screenCapture, state, warnings }) => Effect.gen(function* () {
    vi.stubEnv("ANTHROPIC_API_KEY", "synthetic-key");
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    const r = yield* resource(microphone, screenCapture);
    yield* runCli([...argv]).pipe(Effect.provide(r.deps.layer));
    const report = JSON.parse(r.deps.stdout.join(""));
    expect(report).toEqual({ ready: true, warnings, items: [
      { name: "chromium", need: "optional", state: "ready", size: 211_000_000, install: "pnpm cli install chromium" },
      { name: "claude", need: "required", state: "ready", size: 224_000_000, install: "pnpm cli install claude" },
      { name: "helper", need: "required", state: "ready", install: "swift build -c release --package-path helper" },
      { name: "microphone", need: "optional", state },
      { name: "screen-capture", need: "optional", state: screenCapture ? "ready" : "absent" },
      { name: "speech-ja", need: "required", state: "ready", install: "pnpm cli install speech-ja" },
    ] });
    expect(r.checks).toEqual([true]);
    expect(r.launches).toEqual([]);
    expect(r.deps.stderr).toEqual([]);
    expect(existsSync(r.sessionsDir)).toBe(false);
  }).pipe(Effect.scoped));

  it.live("C4: check --no-screen は画面の確認も項目も出さず、マイクは確認する", () => Effect.gen(function* () {
    const r = yield* resource("authorized", false);
    yield* runCli(["check", "--no-screen"]).pipe(Effect.provide(r.deps.layer));
    const report = JSON.parse(r.deps.stdout.join(""));
    expect(report.ready).toBe(true);
    expect(report.items.map((item: { name: string }) => item.name)).toEqual(["chromium", "claude", "helper", "microphone", "speech-ja"]);
    expect(report.items.find((item: { name: string }) => item.name === "microphone")).toEqual({ name: "microphone", need: "optional", state: "ready" });
    expect(r.checks).toEqual([false]);
    expect(r.launches).toEqual([]);
  }).pipe(Effect.scoped));

  it.live.each([
    { microphone: "denied", warning: "マイクの許可がありません。自分の声が入りません" },
    { microphone: "notDetermined", warning: "マイクの許可が未決定です。開始時に許可のダイアログが出ます" },
  ] as const)("C2・C4: start --no-screen は $microphone を stderr に警告して開始する", ({ microphone, warning }) => Effect.gen(function* () {
    const r = yield* resource(microphone, false);
    yield* runCli(["start", "--app", "us.zoom.xos", "--no-audio", "--no-screen"]).pipe(Effect.provide(r.deps.layer));
    expect(r.deps.stderr.join("")).toBe(warning + "\n");
    expect(r.launches).toHaveLength(1);
    expect(r.launches[0]).toMatchObject({ kind: "run", screen: false });
    expect(r.checks).toEqual([false]);
    expect(existsSync(join(r.deps.stdout.join("").trim(), "log.jsonl"))).toBe(true);
  }).pipe(Effect.scoped));

  const vocabLinesOf = (sessionDir: string) =>
    readFileSync(join(sessionDir, "log.jsonl"), "utf8").split("\n").filter((l) => l !== "").map((l) => JSON.parse(l)).filter((e) => e.type === "vocab");

  it.live.each([
    { content: " 採用のしやすさ \r\n\r\n運用負荷\n", expected: ["採用のしやすさ", "運用負荷"] },
    { content: " \n\r\n", expected: undefined },
  ])("start --criteria の行を順に開始ログへ保存し、空ファイルは属性を足さない（$content）", ({ content, expected }) => Effect.gen(function* () {
    const r = yield* resource("authorized", false);
    const file = join(dirname(r.sessionsDir), "criteria.txt");
    writeFileSync(file, content);
    yield* runCli(["start", "--app", "us.zoom.xos", "--no-audio", "--no-screen", "--criteria", file]).pipe(Effect.provide(r.deps.layer));
    const rows = readFileSync(join(r.deps.stdout.join("").trim(), "log.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const start = rows.find((row) => row.type === "start");
    expect(start).toMatchObject({ type: "start" });
    if (expected === undefined) expect(start).not.toHaveProperty("criteria");
    else expect(start).toHaveProperty("criteria", expected);
  }).pipe(Effect.scoped));

  it.live("resume は --criteria による判断軸の変更を受け付けない", () => Effect.gen(function* () {
    const r = yield* resource("authorized", false);
    const file = join(dirname(r.sessionsDir), "criteria.txt");
    writeFileSync(file, "採用のしやすさ\n");
    const result = yield* Effect.result(runCli(["resume", "--criteria", file]).pipe(Effect.provide(r.deps.layer)));
    expect(Result.isFailure(result)).toBe(true);
    expect(r.launches).toEqual([]);
  }).pipe(Effect.scoped));

  it.live("640: start --vocab は 1 行 1 語で読み（空行は無視）、足した語として vocab の行に残す。読みは全語を 1 回のまとめた呼び出しで作る", () => Effect.gen(function* () {
    const readings = fakeReadings({ 港南店: "kounanten", ゼンデスク: "zendesuku" });
    const r = yield* resource("authorized", false, readyManagedDeps, readings);
    const file = join(dirname(r.sessionsDir), "vocab.txt");
    writeFileSync(file, "港南店\n\nZendesk\n\n読めない語\n");
    yield* runCli(["start", "--app", "us.zoom.xos", "--no-audio", "--no-screen", "--vocab", file]).pipe(Effect.provide(r.deps.layer));
    const sessionDir = r.deps.stdout.join("").trim();

    yield* Effect.promise(() => vi.waitFor(() => expect(vocabLinesOf(sessionDir)).toHaveLength(1)));
    expect(vocabLinesOf(sessionDir)[0].words).toEqual([
      { surface: "港南店", romaji: "kounanten", source: "user" },
      { surface: "Zendesk", romaji: "zendesuku", source: "user" },
      { surface: "読めない語", romaji: null, source: "user" },
    ]);
    expect(readings.calls).toEqual([["港南店", "読めない語", "ゼンデスク"]]);
  }).pipe(Effect.scoped));

  it.live("640: --vocab を付けない start は、語を足さない（vocab の行も読みの呼び出しも無い）", () => Effect.gen(function* () {
    const readings = fakeReadings({ 港南店: "kounanten" });
    const r = yield* resource("authorized", false, readyManagedDeps, readings);
    yield* runCli(["start", "--app", "us.zoom.xos", "--no-audio", "--no-screen"]).pipe(Effect.provide(r.deps.layer));

    expect(vocabLinesOf(r.deps.stdout.join("").trim())).toEqual([]);
    expect(readings.calls).toEqual([]);
  }).pipe(Effect.scoped));

  it.live("640: 存在しないファイルを --vocab に渡した start は、セッションを始めずに失敗する", () => Effect.gen(function* () {
    const r = yield* resource("authorized", false);
    const result = yield* Effect.result(runCli(["start", "--app", "us.zoom.xos", "--no-audio", "--no-screen", "--vocab", join(dirname(r.sessionsDir), "absent.txt")]).pipe(Effect.provide(r.deps.layer)));

    expect(Result.isFailure(result)).toBe(true);
    expect(r.launches).toEqual([]);
  }).pipe(Effect.scoped));

  it.live("title: セッションが無いときと空の題名では理由を出して失敗し、進行中のセッションでは題名を変えて stop の map.md の見出しにも出す", () => Effect.gen(function* () {
    const r = yield* resource("authorized", false);
    const failure = (argv: string[]) => Effect.map(Effect.result(runCli(argv).pipe(Effect.provide(r.deps.layer))), (result) => Result.isFailure(result) ? result.failure : undefined);
    expect(yield* failure(["title", "朝会"])).toMatchObject({ _tag: "ServerFailed", message: "進行中のセッションがありません" });
    yield* runCli(["start", "--app", "us.zoom.xos", "--no-audio", "--no-screen"]).pipe(Effect.provide(r.deps.layer));
    const dir = r.deps.stdout.join("").trim();

    expect(yield* failure(["title", "  "])).toMatchObject({ _tag: "ServerFailed", message: "題名が空です" });
    yield* runCli(["title", "2026-12-09 - 朝会"]).pipe(Effect.provide(r.deps.layer));
    yield* runCli(["stop"]).pipe(Effect.provide(r.deps.layer));

    expect(readFileSync(join(dir, "map.md"), "utf8").split("\n")[0]).toBe("# 2026-12-09 - 朝会");
  }).pipe(Effect.scoped));

  it.live("640: resume は --vocab を受け取らない", () => Effect.gen(function* () {
    const r = yield* resource("authorized", false);
    const file = join(dirname(r.sessionsDir), "vocab.txt");
    writeFileSync(file, "港南店\n");
    const result = yield* Effect.result(runCli(["resume", "--vocab", file]).pipe(Effect.provide(r.deps.layer)));

    expect(Result.isFailure(result)).toBe(true);
  }).pipe(Effect.scoped));
});

const played = (deps: ReturnType<typeof dependencies>) => Effect.gen(function* () {
  yield* runCli(["play", fixture]).pipe(Effect.provide(deps.layer));
  const paths = deps.stdout.join("").trim().split("\n");
  deps.stdout.length = 0;
  return { paths, session: dirname(paths[0]!) };
});

describe("CLI", () => {
  describe("モデルの設定と開始前の拒否（Issue #663）", () => {
    it.effect("models は組み込みと設定名の経路・ローカル可否・現在の利用可否を表示する", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const sessions = join(root, "sessions");
      const config = join(root, "models.json");
      writeFileSync(config, JSON.stringify({ models: {
        fast: { route: "claude", model: "claude-haiku-5-5" },
        ollama: { route: "openai-compatible", model: "qwen", url: "http://localhost:11434/v1" },
        subscription: { route: "chatgpt", model: "gpt-test" },
      } }));
      const deps = dependencies(sessions, "0", { LIVE_MINDMAP_CONFIG: config });

      yield* runCli(["models"]).pipe(Effect.provide(deps.layer));

      const rows = deps.stdout.join("").trim().split("\n");
      expect(rows[0]!.trim().split(/\s+/)).toEqual(["名前", "経路", "ローカル", "使えるか"]);
      const entries = Object.fromEntries(rows.slice(1).map((line) => {
        const match = /^(\S+)\s+(Claude|子プロセス|OpenAI 互換|ChatGPT)\s+(\S+)\s+(.+)$/.exec(line.trim());
        expect(match).not.toBeNull();
        return [match![1], match!.slice(2)];
      }));
      expect(Object.keys(entries).sort()).toEqual(["apple", "claude", "fast", "ollama", "subscription"]);
      expect(entries.claude).toEqual(["Claude", "-", expect.stringContaining("はい")]);
      expect(entries.fast).toEqual(["Claude", "-", expect.stringContaining("はい")]);
      expect(entries.apple).toEqual(["子プロセス", "はい", expect.stringMatching(/いいえ.*準備中/)]);
      expect(entries.ollama).toEqual(["OpenAI 互換", "-", expect.stringContaining("はい")]);
      expect(entries.subscription).toEqual(["ChatGPT", "-", expect.stringContaining("はい")]);
      expect(external.openClaudeUpdater).not.toHaveBeenCalled();
      expect(external.openListener).not.toHaveBeenCalled();
      expect(existsSync(sessions)).toBe(false);
      yield* runCli(["play", fixture]).pipe(Effect.provide(deps.layer));
      expect(external.openClaudeUpdater).toHaveBeenCalledOnce();
      expect(external.openListener).toHaveBeenCalledOnce();
    }));

    it.effect("LIVE_MINDMAP_CONFIG が無い場合は HOME の設定を読む", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const home = join(root, "home");
      mkdirSync(join(home, ".live-mindmap"), { recursive: true });
      writeFileSync(join(home, ".live-mindmap/config.json"), JSON.stringify({ models: { homeModel: { route: "claude", model: "claude-haiku-5-5" } } }));
      const deps = dependencies(join(root, "sessions"), "0", { HOME: home });
      const provider = ConfigProvider.layer(ConfigProvider.fromEnvRecord({ HOME: home, LIVE_MINDMAP_SESSIONS: join(root, "sessions"), LIVE_MINDMAP_PORT: "0" }));
      yield* runCli(["models"]).pipe(Effect.provide(provider), Effect.provide(deps.layer));
      expect(deps.stdout.join("").split("\n").some((line) => /^homeModel\s/.test(line))).toBe(true);
    }));

    it.effect("JSON として壊れた設定は Claude へ戻さず、設定パスを示して開始前に拒む", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const sessions = join(root, "sessions");
      const config = join(root, "config.json");
      writeFileSync(config, "{ invalid json");
      const deps = dependencies(sessions, "0", { LIVE_MINDMAP_CONFIG: config });
      const result = yield* Effect.result(runCli(["models"]).pipe(Effect.provide(deps.layer)));
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(String(result.failure)).toContain("設定ファイルが不正です");
        expect(String(result.failure)).toContain(config);
      }
      expect(existsSync(sessions)).toBe(false);
    }));

    it.effect("スキーマ違反の設定で start すると、設定パス・モデル名・項目を含む 1 行で拒み、セッションのフォルダを作らない", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const sessions = join(root, "sessions");
      const config = join(root, "config.json");
      writeFileSync(config, JSON.stringify({ models: { compatible: { route: "openai-compatible", model: "qwen" } } }));
      const deps = dependencies(sessions, "0", { LIVE_MINDMAP_CONFIG: config });
      const result = yield* Effect.result(runCli(["start", "--app", "us.zoom.xos"]).pipe(Effect.provide(deps.layer)));
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        const message = String(result.failure);
        expect(message).toMatch(/設定ファイルが不正です: [^\n]+（「models\.compatible」の url:[^\n]+）$/);
        expect(message).toContain(config);
      }
      expect(deps.stdout).toEqual([]);
      expect(existsSync(sessions)).toBe(false);
    }));

    it.effect("設定パスがディレクトリなら読込失敗を拒み、ファイルに直せば同じ入口で読める", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const config = join(root, "config.json");
      mkdirSync(config);
      const deps = dependencies(join(root, "sessions"), "0", { LIVE_MINDMAP_CONFIG: config });
      const result = yield* Effect.result(runCli(["models"]).pipe(Effect.provide(deps.layer)));
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) expect(String(result.failure)).toContain(config);
      expect(deps.stdout).toEqual([]);
      yield* Effect.promise(() => rm(config, { recursive: true }));
      writeFileSync(config, "{}");
      yield* runCli(["models"]).pipe(Effect.provide(deps.layer));
      expect(deps.stdout.join("")).toContain("claude");
    }));

    it.effect("準備中の Mac の start --local は HTTP 送信より前に拒み、Claude の開始は同じ入口から送信する", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const sessions = join(root, "sessions");
      const deps = dependencies(sessions);
      const { HttpClient, HttpClientResponse } = yield* Effect.promise(() => import("effect/http"));
      const requests: string[] = [];
      const client = HttpClient.make((request) => Effect.sync(() => {
        requests.push(request.url);
        return HttpClientResponse.fromWeb(request, new Response(JSON.stringify({ dir: "/fake/session" }), { headers: { "content-type": "application/json" } }));
      }));
      const run = (argv: string[]) => runCli(argv).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.provide(deps.layer));

      const refused = yield* Effect.result(run(["start", "--app", "us.zoom.xos", "--local"]));
      expect(Result.isFailure(refused)).toBe(true);
      if (Result.isFailure(refused)) expect(String(refused.failure)).toMatch(/準備中/);
      expect(requests).toEqual([]);
      expect(existsSync(sessions)).toBe(false);
      yield* run(["start", "--app", "us.zoom.xos", "--model", "claude"]);
      expect(requests).toHaveLength(1);
      expect(deps.stdout.join("")).toBe("/fake/session\n");
    }));

    it.effect("play の未サインイン ChatGPT は待受け・updater・フォルダ生成より前に拒む", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const sessions = join(root, "sessions");
      const config = join(root, "models.json");
      writeFileSync(config, JSON.stringify({ models: { subscription: { route: "chatgpt", model: "gpt-test" } } }));
      const deps = dependencies(sessions, "0", { LIVE_MINDMAP_CONFIG: config });

      const result = yield* Effect.result(runCli(["play", fixture, "--model", "subscription"]).pipe(Effect.provide(deps.layer)));
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        const lines = String(result.failure).split("\n");
        expect(lines).toHaveLength(2);
        expect(lines[0]).toMatch(/サインイン.*(してい|ありません|必要)|未.*サインイン/);
        expect(lines[1]).toContain("live-mindmap login chatgpt");
      }
      expect(external.openListener).not.toHaveBeenCalled();
      expect(external.openClaudeUpdater).not.toHaveBeenCalled();
      expect(existsSync(sessions)).toBe(false);
      yield* runCli(["play", fixture, "--model", "claude"]).pipe(Effect.provide(deps.layer));
      expect(external.openListener).toHaveBeenCalledOnce();
      expect(external.openClaudeUpdater).toHaveBeenCalledOnce();
      expect(readdirSync(sessions)).toHaveLength(1);
    }));
  });

  describe("play の判定による振り分け（Issue #984）", () => {
    const judgeClient = () => {
      const urls: string[] = [];
      const client = HttpClient.make((request) => Effect.sync(() => {
        urls.push(request.url);
        const body = request.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body)) : { questions: { route: {} } };
        const name = Object.keys(body.questions)[0]!;
        return HttpClientResponse.fromWeb(request, new Response(JSON.stringify({ answers: { [name]: { type: "noul", noul: 0.9 } } }), { headers: { "content-type": "application/json" } }));
      }));
      return { urls, client };
    };
    const judging = { LIVE_MINDMAP_JUDGE: "jev", TYPESAFE_AI_API_KEY: "synthetic-key" };

    it.effect("既定のモデルで判定が選ばれていると、play は 1 回の差分更新ごとに判定を呼び、Sonnet・Haiku の 2 本の updater を準備する", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const deps = dependencies(join(root, "sessions"), "0", judging);
      const { calls } = scripted();
      const judged = judgeClient();
      yield* runCli(["play", fixture]).pipe(Effect.provideService(HttpClient.HttpClient, judged.client), Effect.provide(deps.layer));
      expect(calls).toHaveLength(3);
      expect(judged.urls).toHaveLength(3);
      expect(judged.urls.every((u) => u.startsWith("https://api.typesafe.ai/"))).toBe(true);
      expect(external.openClaudeUpdater).toHaveBeenCalledTimes(2);
    }));

    it.effect("--model で claude を名指しすると判定を呼ばず、updater は 1 本だけ準備する", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const deps = dependencies(join(root, "sessions"), "0", judging);
      const { calls } = scripted();
      const judged = judgeClient();
      yield* runCli(["play", fixture, "--model", "claude"]).pipe(Effect.provideService(HttpClient.HttpClient, judged.client), Effect.provide(deps.layer));
      expect(calls).toHaveLength(3);
      expect(judged.urls).toEqual([]);
      expect(external.openClaudeUpdater).toHaveBeenCalledOnce();
    }));

    const startRequest = (argv: string[]) => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const sessions = join(root, "sessions");
      const deps = dependencies(sessions, "0", judging);
      mkdirSync(dirname(modelTransferTokenPath(sessions, 0)), { recursive: true });
      writeFileSync(modelTransferTokenPath(sessions, 0), "synthetic-token");
      const sent: { body: Record<string, unknown>; token: string | undefined }[] = [];
      const client = HttpClient.make((request) => Effect.sync(() => {
        const body = request.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body)) : {};
        sent.push({ body, token: request.headers[MODEL_TRANSFER_HEADER] });
        return HttpClientResponse.fromWeb(request, new Response(JSON.stringify({ dir: "/fake/session" }), { headers: { "content-type": "application/json" } }));
      }));
      yield* runCli(argv).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.provide(deps.layer));
      return sent;
    });

    it.effect("start は、鍵ありでモデルを指定しないと、解決した判定を転送用トークンつきでサーバーへ送る", () => Effect.gen(function* () {
      const sent = yield* startRequest(["start", "--app", "us.zoom.xos"]);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.token).toBe("synthetic-token");
      expect(sent[0]!.body.judge).toMatchObject({ name: "jev", route: "system-one", apiKeyEnv: "TYPESAFE_AI_API_KEY" });
    }));

    it.effect("start は、--model で claude を名指しすると判定を送らない", () => Effect.gen(function* () {
      const sent = yield* startRequest(["start", "--app", "us.zoom.xos", "--model", "claude"]);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.body).not.toHaveProperty("judge");
    }));

    const cloudflare = { CLOUDFLARE_API_TOKEN: "cf-token", CLOUDFLARE_ACCOUNT_ID: "acct-123" };

    it.effect("play --judge clef-flash は、Cloudflare の鍵が 2 つあれば Workers AI の宛先で判定を呼ぶ", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const deps = dependencies(join(root, "sessions"), "0", cloudflare);
      const { calls } = scripted();
      const judged = judgeClient();
      yield* runCli(["play", fixture, "--judge", "clef-flash"]).pipe(Effect.provideService(HttpClient.HttpClient, judged.client), Effect.provide(deps.layer));
      expect(calls).toHaveLength(3);
      expect(judged.urls).toHaveLength(3);
      expect(judged.urls.every((u) => u === "https://api.cloudflare.com/client/v4/accounts/acct-123/ai/run/@cf/cloudflare/clef-flash")).toBe(true);
      expect(external.openClaudeUpdater).toHaveBeenCalledTimes(2);
    }));

    it.effect("play --judge clef は、アカウント ID が無ければ判定を呼ばず、断りもせず updater は 1 本だけ準備する", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const deps = dependencies(join(root, "sessions"), "0", { CLOUDFLARE_API_TOKEN: "cf-token" });
      const { calls } = scripted();
      const judged = judgeClient();
      yield* runCli(["play", fixture, "--judge", "clef"]).pipe(Effect.provideService(HttpClient.HttpClient, judged.client), Effect.provide(deps.layer));
      expect(calls).toHaveLength(3);
      expect(judged.urls).toEqual([]);
      expect(external.openClaudeUpdater).toHaveBeenCalledOnce();
    }));

    it.effect("start --judge clef は、鍵の値ではなく環境変数の名前（トークンとアカウント ID）を転送する", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const sessions = join(root, "sessions");
      const deps = dependencies(sessions, "0", cloudflare);
      mkdirSync(dirname(modelTransferTokenPath(sessions, 0)), { recursive: true });
      writeFileSync(modelTransferTokenPath(sessions, 0), "synthetic-token");
      const bodies: Record<string, unknown>[] = [];
      const client = HttpClient.make((request) => Effect.sync(() => {
        bodies.push(request.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body)) : {});
        return HttpClientResponse.fromWeb(request, new Response(JSON.stringify({ dir: "/fake/session" }), { headers: { "content-type": "application/json" } }));
      }));
      yield* runCli(["start", "--app", "us.zoom.xos", "--judge", "clef"]).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.provide(deps.layer));
      expect(bodies).toHaveLength(1);
      expect(bodies[0]!.judge).toMatchObject({ name: "clef", route: "system-one", model: "clef", apiKeyEnv: "CLOUDFLARE_API_TOKEN", accountIdEnv: "CLOUDFLARE_ACCOUNT_ID", timeoutMs: 2000 });
      expect(JSON.stringify(bodies[0])).not.toContain("cf-token");
      expect(JSON.stringify(bodies[0])).not.toContain("acct-123");
    }));

    it.effect("開始が断られる（存在しない判定の名前）と、判定も updater も呼ばず、待受けもフォルダも作らない", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const sessions = join(root, "sessions");
      const deps = dependencies(sessions, "0", judging);
      const judged = judgeClient();
      const result = yield* Effect.result(runCli(["play", fixture, "--judge", "no-such-judge"]).pipe(Effect.provideService(HttpClient.HttpClient, judged.client), Effect.provide(deps.layer)));
      expect(Result.isFailure(result)).toBe(true);
      expect(judged.urls).toEqual([]);
      expect(external.openClaudeUpdater).not.toHaveBeenCalled();
      expect(external.openListener).not.toHaveBeenCalled();
      expect(existsSync(sessions)).toBe(false);
    }));
  });

  it.effect("文字起こしを再生すると、export --format json がその時点のマップを標準出力に出す", () => Effect.gen(function* () {
    const dir = yield* temporaryDirectory;
    const deps = dependencies(dir);
    const { calls } = scripted();

    yield* runCli(["play", fixture]).pipe(Effect.provide(deps.layer));
    expect(calls.map((c) => c.fresh.map((u) => u.id))).toEqual([["r1"], ["r2"], ["r3"]]);

    deps.stdout.length = 0;
    yield* runCli(["export", "--format", "json"]).pipe(Effect.provide(deps.layer));
    const exported = JSON.parse(deps.stdout.join(""));
    expect(exported.root).toMatchObject({
      kind: "会議",
      children: [
        {
          kind: "議題",
          text: "採用",
          children: [
            {
              kind: "論点",
              text: "面接は何回か",
              pointStatus: "決定済み",
              children: [
                {
                  kind: "決定",
                  text: "2 回にする",
                  evidence: [{ id: "r3", track: "相手", start: 19.2, end: 28.0, text: "2 回にしましょう" }],
                },
              ],
            },
          ],
        },
      ],
    });
  }));

  it.effect("再生が終わると、ログと同じフォルダに map.md・map.json・map.drawnix・map.png・map.html を書き出し、そのパスを順に出力する", () => Effect.gen(function* () {
    const dir = yield* temporaryDirectory;
    const deps = dependencies(dir, "12345");
    yield* runCli(["play", fixture]).pipe(Effect.provide(deps.layer));
    const paths = deps.stdout.join("").trimEnd().split("\n");
    const session = dirname(paths[0]!);

    expect(external.openListener.mock.calls[0]?.[0]).toBe(12345);
    expect(session.startsWith(dir + "/")).toBe(true);
    expect(paths).toEqual([join(session, "map.md"), join(session, "map.json"), join(session, "map.drawnix"), join(session, "map.png"), join(session, "map.html")]);
    expect(deps.stdout.join("")).toBe(paths.map((path) => path + "\n").join(""));
    const files = yield* Effect.tryPromise(() => readdir(session));
    expect(files.sort()).toEqual(expect.arrayContaining(["log.jsonl", "map.md", "map.json", "map.drawnix", "map.png", "map.html"]));
    const md = yield* Effect.tryPromise(() => readFile(join(session, "map.md"), "utf8"));
    expect(md).toContain("# short");
    expect(md).toContain("面接は何回か → 2 回にする");
    const drawnix = JSON.parse(yield* Effect.tryPromise(() => readFile(join(session, "map.drawnix"), "utf8")));
    expect(drawnix).toMatchObject({ type: "drawnix", elements: [{ type: "mindmap" }] });
    expect(files).not.toContain("map-audio.html");
    expect(deps.mix.calls).toEqual([]);
    expect(deps.stderr.join("")).not.toContain("map-audio");
  }));

  it.effect("map.html には log.jsonl の出来事がそのまま埋め込まれる（偽のビルドのテンプレートに差し込む）", () => Effect.gen(function* () {
    const dir = yield* temporaryDirectory;
    const deps = dependencies(dir);
    const { session } = yield* played(deps);

    const log = (yield* Effect.tryPromise(() => readFile(join(session, "log.jsonl"), "utf8")))
      .split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l));
    const html = yield* Effect.tryPromise(() => readFile(join(session, "map.html"), "utf8"));
    const match = new RegExp(`<script type="application/json" id="${REVIEW_LOG_ELEMENT_ID}">([\\s\\S]*?)</script>`).exec(html);
    expect(match).not.toBeNull();
    expect(match![1]).not.toContain("<");
    expect(JSON.parse(match![1]!)).toEqual(log);
    expect(log.length).toBeGreaterThan(0);
  }));

  it.effect("再生で map.html のビルドが失敗しても、ほかの 4 つを書き、そのパスを出す。理由は標準エラーに残し、map.html は作らない", () => Effect.gen(function* () {
    const dir = yield* temporaryDirectory;
    const deps = dependencies(dir);
    deps.reviewFailure.error = new ReviewPageFailed({ message: "ビルドに失敗" });

    yield* runCli(["play", fixture]).pipe(Effect.provide(deps.layer));

    expect(deps.stderr.join("")).toContain("map.html を書き出せませんでした: ビルドに失敗");
    const [session] = yield* Effect.tryPromise(() => readdir(dir));
    const files = yield* Effect.tryPromise(() => readdir(join(dir, session!)));
    expect(files).toEqual(expect.arrayContaining(["map.md", "map.json", "map.drawnix", "map.png"]));
    expect(files).not.toContain("map.html");
    expect(deps.stdout.join("").trim().split("\n").map((l) => basename(l))).toEqual(["map.md", "map.json", "map.drawnix", "map.png"]);
  }));

  it.effect("再生の map.png は、書き出した map.md・map.json と同じ、再生の最後のマップを撮る（1 回だけ取ったスナップショットを渡す）", () => Effect.gen(function* () {
    const dir = yield* temporaryDirectory;
    const deps = dependencies(dir);
    const { paths } = yield* played(deps);

    expect(deps.captures).toHaveLength(1);
    expect(deps.captures[0]!.nodes.map((x) => x.text)).toEqual(["short", "採用", "面接は何回か", "2 回にする"]);
    expect(deps.captures[0]!.round).toBe(3);
    expect(paths).toHaveLength(5);
  }));

  it.effect("再生で map.png の撮影が失敗しても、画像だけ諦めて、map.html を含む 4 つを書き、そのパスを出す。理由は標準エラーに残す", () => Effect.gen(function* () {
    const dir = yield* temporaryDirectory;
    const deps = dependencies(dir);
    deps.captureFailure.error = new CaptureFailed({ message: "撮影に失敗" });

    yield* runCli(["play", fixture]).pipe(Effect.provide(deps.layer));

    expect(deps.stderr.join("")).toContain("map.png を書き出せませんでした: 撮影に失敗");
    const [session] = yield* Effect.tryPromise(() => readdir(dir));
    const files = yield* Effect.tryPromise(() => readdir(join(dir, session!)));
    expect(files).toEqual(expect.arrayContaining(["map.md", "map.json", "map.drawnix", "map.html"]));
    expect(files).not.toContain("map.png");
    expect(deps.stdout.join("").trim().split("\n").map((l) => basename(l))).toEqual(["map.md", "map.json", "map.drawnix", "map.html"]);
  }));

  it.effect("再生の撮影の失敗の理由に改行があっても、標準エラーの警告は 1 行にする", () => Effect.gen(function* () {
    const dir = yield* temporaryDirectory;
    const deps = dependencies(dir);
    deps.captureFailure.error = new CaptureFailed({ message: "撮影に失敗\n詳細" });

    yield* runCli(["play", fixture]).pipe(Effect.provide(deps.layer));

    const warning = deps.stderr.find((line) => line.startsWith("map.png を書き出せませんでした:"));
    expect(warning).toContain("撮影に失敗 詳細");
    expect(warning).not.toContain("pnpm cli install");
    expect(warning).toMatch(/^[^\n]+\n$/);
  }));

  it.effect("再生の map.html のビルドの失敗の理由に改行があっても、標準エラーの警告は 1 行にする", () => Effect.gen(function* () {
    const dir = yield* temporaryDirectory;
    const deps = dependencies(dir);
    deps.reviewFailure.error = new ReviewPageFailed({ message: "ビルドに失敗\n詳細" });

    yield* runCli(["play", fixture]).pipe(Effect.provide(deps.layer));

    expect(deps.stderr).toContain("map.html を書き出せませんでした: ビルドに失敗 詳細\n");
  }));

  it.effect("再生の最後にテキストの 3 形式を書けないときは、CommandFailed で失敗し、理由を 1 行で伝える。パスは出さない", () => Effect.gen(function* () {
    const dir = yield* temporaryDirectory;
    const deps = dependencies(dir);
    external.openClaudeUpdater.mockReturnValue({
      update: () => Effect.sync(() => {
        const [session] = readdirSync(dir);
        mkdirSync(join(dir, session!, "map.md"));
        return { ops: [] };
      }),
      close: vi.fn(),
    });

    const result = yield* Effect.result(runCli(["play", fixture]).pipe(Effect.provide(deps.layer)));

    expect(Result.isFailure(result)).toBe(true);
    const failure = Result.isFailure(result) ? (result.failure as { _tag: string; message: string }) : undefined;
    expect(failure?._tag).toBe("CommandFailed");
    expect(failure?.message).toContain("map.md");
    expect(failure?.message).not.toContain("\n");
    expect(deps.stdout).toEqual([]);
  }));

  it.effect("map.json は、直後の export --format json の出力と同じ内容", () => Effect.gen(function* () {
    const dir = yield* temporaryDirectory;
    const deps = dependencies(dir);
    const { session } = yield* played(deps);

    yield* runCli(["export", "--format", "json"]).pipe(Effect.provide(deps.layer));
    expect(yield* Effect.tryPromise(() => readFile(join(session, "map.json"), "utf8"))).toBe(deps.stdout.join(""));
  }));

  it.effect("形式を指定しない export は Markdown を標準出力に出し、ファイルは作らない", () => Effect.gen(function* () {
    const dir = yield* temporaryDirectory;
    const deps = dependencies(dir);
    const { session } = yield* played(deps);
    const before = (yield* Effect.tryPromise(() => readdir(session))).sort();

    yield* runCli(["export"]).pipe(Effect.provide(deps.layer));
    const md = deps.stdout.join("");
    expect(md.startsWith("# short")).toBe(true);
    expect(md).toContain("面接は何回か → 2 回にする");
    expect((yield* Effect.tryPromise(() => readdir(session))).sort()).toEqual(before);
    expect(md).toBe(yield* Effect.tryPromise(() => readFile(join(session, "map.md"), "utf8")));
  }));

  it.effect("再生の途中でも、export はその時点のマップを標準出力に出し、ファイルは作らない", () => Effect.gen(function* () {
    const dir = yield* temporaryDirectory;
    const deps = dependencies(dir);
    const reachedThird = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let calls = 0;
    external.openClaudeUpdater.mockReturnValue({
      update: () => Effect.suspend(() => {
        const ops = script[calls++] ?? [];
        if (calls === 3) {
          Deferred.doneUnsafe(reachedThird, Effect.void);
          return Deferred.await(release).pipe(Effect.as({ ops }));
        }
        return Effect.succeed({ ops });
      }),
      close: () => {},
    });

    const playing = yield* runCli(["play", fixture]).pipe(Effect.provide(deps.layer), Effect.forkChild);
    yield* Deferred.await(reachedThird);

    const [session] = yield* Effect.tryPromise(() => readdir(dir));
    const sessionDir = join(dir, session!);
    const before = (yield* Effect.tryPromise(() => readdir(sessionDir))).sort();
    expect(before).toEqual(["export.json", "log.jsonl"]);

    yield* runCli(["export"]).pipe(Effect.provide(deps.layer));
    const md = deps.stdout.join("");
    expect(md.startsWith("# short")).toBe(true);
    expect(md).toContain("面接は何回か（未決）");
    expect(md).not.toContain("→ 決定");

    deps.stdout.length = 0;
    yield* runCli(["export", "--format", "json"]).pipe(Effect.provide(deps.layer));
    const exported = JSON.parse(deps.stdout.join(""));
    expect(exported.root.children[0].children[0]).toMatchObject({ kind: "論点", text: "面接は何回か", pointStatus: "未決", children: [] });
    expect((yield* Effect.tryPromise(() => readdir(sessionDir))).sort()).toEqual(before);

    Deferred.doneUnsafe(release, Effect.void);
    yield* Fiber.join(playing);
  }));

  it.effect("--realtime を付けない再生は、仮想時計を進めなくても終わる（待ち時間なし）", () => Effect.gen(function* () {
    const dir = yield* temporaryDirectory;
    const deps = dependencies(dir);
    // it.effect は TestClock なので、再生が待てばこの Effect は終わらない
    yield* runCli(["play", fixture]).pipe(Effect.provide(deps.layer));
    expect(deps.captures).toHaveLength(1);
  }));

  describe("play の差分更新（claude.ts）", () => {
    it.effect("再生のために 1 つ開き、1 回の再生の全発言を同じ updater に渡し、再生が終わったら閉じる", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      const { calls, close } = scripted();

      yield* runCli(["play", fixture]).pipe(Effect.provide(deps.layer));

      expect(external.openClaudeUpdater).toHaveBeenCalledTimes(1);
      expect(calls).toHaveLength(3);
      expect(close).toHaveBeenCalledTimes(1);
    }));

    it.effect("再生が失敗しても、開いた updater は閉じる", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      const { close } = scripted();

      const result = yield* Effect.result(
        runCli(["play", join(dir, "無い.transcript.json")]).pipe(Effect.provide(deps.layer)),
      );

      expect(Result.isFailure(result)).toBe(true);
      expect(close).toHaveBeenCalledTimes(1);
    }));
  });

  describe("restore", () => {
    const adoptionScript: Op[][] = script;

    const playInto = (deps: ReturnType<typeof dependencies>, ops: Op[][]) => Effect.gen(function* () {
      scripted(ops);
      yield* runCli(["play", fixture]).pipe(Effect.provide(deps.layer));
      const session = dirname(deps.stdout.join("").split("\n")[0]!);
      deps.stdout.length = 0;
      yield* runCli(["export", "--format", "json"]).pipe(Effect.provide(deps.layer));
      const before = deps.stdout.join("");
      deps.stdout.length = 0;
      return { session, before };
    });

    it.effect("落ちた後に、ログから差分更新を呼ばずに元と同じマップへ戻し、export で読める", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      const { session, before } = yield* playInto(deps, adoptionScript);
      rmSync(join(session, "export.json"));
      appendFileSync(join(session, "log.jsonl"), JSON.stringify({ type: "jev", at: "2026-10-01T00:00:00.000Z" }) + "\n");
      external.openClaudeUpdater.mockReset();

      yield* runCli(["restore"]).pipe(Effect.provide(deps.layer));
      expect(deps.stdout.join("").trim()).toBe(session);
      expect(external.openClaudeUpdater).not.toHaveBeenCalled();

      deps.stdout.length = 0;
      yield* runCli(["export", "--format", "json"]).pipe(Effect.provide(deps.layer));
      expect(deps.stdout.join("")).toBe(before);
    }));

    it.effect("復元してもログを書き足さない", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      const { session } = yield* playInto(deps, adoptionScript);
      const logBefore = readFileSync(join(session, "log.jsonl"), "utf8");

      yield* runCli(["restore"]).pipe(Effect.provide(deps.layer));
      expect(readFileSync(join(session, "log.jsonl"), "utf8")).toBe(logBefore);
    }));

    it.effect("セッションが複数あれば最新のものを復元し、export がその最新のマップを出す", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      const first = yield* playInto(deps, adoptionScript);
      const oldDir = join(dir, "2000-01-01T00-00-00.000Z");
      renameSync(first.session, oldDir);
      const second = yield* playInto(deps, [[{ op: "add", ref: "t1", parent: "root", kind: "議題", text: "予算", evidence: ["r1"] }]]);
      expect(second.session).not.toBe(oldDir);
      expect(first.before).not.toBe(second.before);
      rmSync(join(second.session, "export.json"));

      yield* runCli(["restore"]).pipe(Effect.provide(deps.layer));
      expect(deps.stdout.join("").trim()).toBe(second.session);

      deps.stdout.length = 0;
      yield* runCli(["export", "--format", "json"]).pipe(Effect.provide(deps.layer));
      expect(deps.stdout.join("")).toBe(second.before);
    }));

    it.effect("ログのない、より新しいフォルダがあっても、ログのある最新のセッションを復元する", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      const { session } = yield* playInto(deps, adoptionScript);
      mkdirSync(join(dir, "9999-12-31T00-00-00.000Z"));

      yield* runCli(["restore"]).pipe(Effect.provide(deps.layer));
      expect(deps.stdout.join("").trim()).toBe(session);
    }));

    describe("語彙の溜まり（Issue #645）", () => {
      const SESSION_NAME = "2026-10-01T00-00-00.000Z";
      const crashedLog = [
        { type: "start", title: "定例" },
        { type: "vocab-pool", session: 3 },
        { type: "vocab", words: [
          { surface: "港南店", romaji: "kounanten", source: "screen" },
          { surface: "Zendesk", romaji: "zendesuku", source: "screen" },
          { surface: "葛西", romaji: "kasai", source: "user" },
        ] },
        { type: "remark", remark: { id: "r1", track: "相手", start: 0, end: 5, text: "港南店に行きます" }, raw: "江南店に行きます" },
      ];
      const writeLog = (root: string, lines: Record<string, unknown>[]) => {
        const session = join(root, SESSION_NAME);
        mkdirSync(session, { recursive: true });
        writeFileSync(join(session, "log.jsonl"), lines.map((line, i) => JSON.stringify({ at: `2026-10-01T00:00:${String(i).padStart(2, "0")}.000Z`, ...line })).join("\n") + "\n");
        return session;
      };
      const writePool = (root: string, pool: unknown) => writeFileSync(vocabularyPoolPath(root), JSON.stringify(pool));
      const bySurface = <T extends { surface: string }>(pool: { words: T[] }) => [...pool.words].sort((a, b) => a.surface.localeCompare(b.surface, "ja"));

      it.effect("組み直したセッションの、話された語（直して出た語を含む）と足した語が溜まりに入り、映っただけの語は入らない。ログは書き足さない", () => Effect.gen(function* () {
        const root = yield* temporaryDirectory;
        const session = writeLog(root, crashedLog);
        writePool(root, { sessions: 3, words: [] });
        const logBefore = readFileSync(join(session, "log.jsonl"), "utf8");
        const deps = dependencies(root);

        yield* runCli(["restore"]).pipe(Effect.provide(deps.layer));

        const pool = JSON.parse(readFileSync(vocabularyPoolPath(root), "utf8"));
        expect(pool.sessions).toBe(3);
        expect(bySurface(pool)).toEqual(bySurface({ words: [
          { surface: "港南店", romaji: "kounanten", source: "spoken", lastSpoken: 3 },
          { surface: "葛西", romaji: "kasai", source: "user", lastSpoken: 0 },
        ] }));
        expect(readFileSync(join(session, "log.jsonl"), "utf8")).toBe(logBefore);
        expect(existsSync(join(session, "export.json"))).toBe(true);
      }));

      it.effect("同じセッションを 2 回 restore しても、溜まりは同じ（始めたセッションの数も増えない）", () => Effect.gen(function* () {
        const root = yield* temporaryDirectory;
        writeLog(root, crashedLog);
        writePool(root, { sessions: 3, words: [] });
        const deps = dependencies(root);

        yield* runCli(["restore"]).pipe(Effect.provide(deps.layer));
        const once = readFileSync(vocabularyPoolPath(root), "utf8");
        expect(JSON.parse(once).words).toHaveLength(2);
        yield* runCli(["restore"]).pipe(Effect.provide(deps.layer));

        expect(readFileSync(vocabularyPoolPath(root), "utf8")).toBe(once);
      }));

      it.effect("溜まりに無かった語は、読みもログの vocab の行から入る（溜まりのファイルが無くても、ログの番号を始めたセッションの数にする）", () => Effect.gen(function* () {
        const root = yield* temporaryDirectory;
        writeLog(root, crashedLog);

        yield* runCli(["restore"]).pipe(Effect.provide(dependencies(root).layer));

        const pool = JSON.parse(readFileSync(vocabularyPoolPath(root), "utf8"));
        expect(pool.sessions).toBe(3);
        expect(Object.fromEntries(pool.words.map((w: { surface: string; romaji: string }) => [w.surface, w.romaji]))).toEqual({ 港南店: "kounanten", 葛西: "kasai" });
      }));

      it.effect("vocab-pool の行が無いログ（play のフォルダ・古いログ）を restore しても、溜まりを作らず、あるファイルも変えない", () => Effect.gen(function* () {
        const root = yield* temporaryDirectory;
        const deps = dependencies(root);
        const { session } = yield* playInto(deps, adoptionScript);
        expect(readFileSync(join(session, "log.jsonl"), "utf8")).not.toContain("vocab-pool");

        yield* runCli(["restore"]).pipe(Effect.provide(deps.layer));
        expect(existsSync(vocabularyPoolPath(root))).toBe(false);

        const pool = JSON.stringify({ sessions: 5, words: [{ surface: "古い", romaji: "furui", source: "spoken", lastSpoken: 4 }] });
        writeFileSync(vocabularyPoolPath(root), pool);
        yield* runCli(["restore"]).pipe(Effect.provide(deps.layer));
        expect(readFileSync(vocabularyPoolPath(root), "utf8")).toBe(pool);
      }));

      it.effect("playの補足には元ログのcarriedだけを渡し、画面とその会議のuser語彙を混ぜない", () => Effect.gen(function* () {
        const root = yield* temporaryDirectory;
        const source = join(root, "saved");
        mkdirSync(source);
        const words = [
          { surface: "前の会議の語", romaji: null, source: "carried" },
          { surface: "画面だけ", romaji: null, source: "screen" },
          { surface: "その場の入力", romaji: null, source: "user" },
        ];
        writeFileSync(join(source, "log.jsonl"), [
          { type: "start", title: "合成会議" },
          { type: "vocab", words },
          { type: "remark", remark: { id: "r1", track: "相手", start: 0, end: 1, text: "前の会議の語を確認します" } },
        ].map((line) => JSON.stringify(line)).join("\n") + "\n");
        const calls: SupplementInput[] = [];
        external.openClaudeUpdater.mockReturnValue({
          update: () => Effect.succeed({ ops: [{ op: "add", ref: "topic", parent: "root", kind: "議題", text: "確認", evidence: ["r1"] }] }),
          supplement: (input: SupplementInput) => Effect.sync(() => { calls.push(input); return { op: null, category: null }; }),
          close: () => {},
        });
        yield* runCli(["play", source]).pipe(Effect.provide(dependencies(root).layer));
        expect(calls).toHaveLength(1);
        expect(calls[0]!.carriedTerms).toEqual(["前の会議の語"]);
      }));

      it.effect("play は溜まりを読まず、書き換えない（play で作ったセッションに vocab-pool の行も carried の行も無い）", () => Effect.gen(function* () {
        const root = yield* temporaryDirectory;
        const pool = JSON.stringify({ sessions: 5, words: [{ surface: "港南店", romaji: "kounanten", source: "spoken", lastSpoken: 4 }] });
        writePool(root, JSON.parse(pool));
        const deps = dependencies(root);

        const { session } = yield* playInto(deps, adoptionScript);

        expect(readFileSync(vocabularyPoolPath(root), "utf8")).toBe(pool);
        const log = readFileSync(join(session, "log.jsonl"), "utf8");
        expect(log).not.toContain("carried");
        expect(log).not.toContain("港南店");
      }));
    });

    it.effect("セッションがなければタグ付きの失敗にする", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);

      const result = yield* Effect.result(runCli(["restore"]).pipe(Effect.provide(deps.layer)));

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(Predicate.hasProperty(result.failure, "_tag")).toBe(true);
      expect(CliError.isCliError(result.failure)).toBe(false);
      expect(deps.stdout).toEqual([]);
      expect(deps.stderr).toEqual([]);
    }));
  });

  describe("vocab（Issue #646）", () => {
    const POOL = {
      sessions: 10,
      words: [
        { surface: "港南店", romaji: "kounanten", source: "spoken", lastSpoken: 7 },
        { surface: "葛西", romaji: "kasai", source: "user", lastSpoken: 0 },
        { surface: "Zendesk", romaji: "zendesuku", source: "user", lastSpoken: 9 },
      ],
    };
    const writePool = (root: string, pool: unknown) => writeFileSync(vocabularyPoolPath(root), JSON.stringify(pool));
    const readPool = (root: string) => JSON.parse(readFileSync(vocabularyPoolPath(root), "utf8"));
    const failureMessage = (failure: unknown) => {
      expect(Predicate.hasProperty(failure, "_tag")).toBe(true);
      expect(CliError.isCliError(failure)).toBe(false);
      return Predicate.hasProperty(failure, "message") ? String(failure.message) : "";
    };

    it.effect("list は溜まりの語を、表記・出どころ・最後に話されてからのセッション数で表に出す（足しただけで話されていない語は「未」）。ファイルは変えない", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      writePool(root, POOL);
      const before = readFileSync(vocabularyPoolPath(root), "utf8");
      const deps = dependencies(root);

      yield* runCli(["vocab", "list"]).pipe(Effect.provide(deps.layer));

      const lines = deps.stdout.join("").trimEnd().split("\n");
      expect(lines).toEqual([
        "| 表記 | 出どころ | 最後に話されてからのセッション数 |",
        "| --- | --- | --- |",
        "| 港南店 | 話された語 | 3 |",
        "| 葛西 | 足した語 | 未 |",
        "| Zendesk | 足した語 | 1 |",
      ]);
      expect(readFileSync(vocabularyPoolPath(root), "utf8")).toBe(before);
    }));

    it.effect("list は溜まりが空（ファイルが無い）なら、空だと分かる 1 行を出し、ファイルを作らない", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const deps = dependencies(root);

      yield* runCli(["vocab", "list"]).pipe(Effect.provide(deps.layer));

      const lines = deps.stdout.join("").trimEnd().split("\n");
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain("|");
      expect(lines[0]!.length).toBeGreaterThan(0);
      expect(existsSync(vocabularyPoolPath(root))).toBe(false);
    }));

    it.effect("list は語が 0 件の溜まりのファイルでも、空だと分かる 1 行を出す", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      writePool(root, { sessions: 3, words: [] });
      const deps = dependencies(root);

      yield* runCli(["vocab", "list"]).pipe(Effect.provide(deps.layer));

      expect(deps.stdout.join("").trimEnd().split("\n")).toHaveLength(1);
      expect(deps.stdout.join("")).not.toContain("|");
    }));

    it.effect("forget は表記が完全一致した語だけを消し、始めたセッションの数とほかの語はそのまま。成功の結果を標準出力に 1 行出す", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      writePool(root, POOL);
      const deps = dependencies(root);

      yield* runCli(["vocab", "forget", "港南店"]).pipe(Effect.provide(deps.layer));

      expect(readPool(root)).toEqual({ sessions: 10, words: [POOL.words[1], POOL.words[2]] });
      expect(deps.stdout.join("")).toContain("港南店");
      expect(deps.stderr).toEqual([]);
      deps.stdout.length = 0;
      yield* runCli(["vocab", "list"]).pipe(Effect.provide(deps.layer));
      expect(deps.stdout.join("")).not.toContain("港南店");
    }));

    it.effect("forget は足した語も消せる", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      writePool(root, POOL);

      yield* runCli(["vocab", "forget", "葛西"]).pipe(Effect.provide(dependencies(root).layer));

      expect(readPool(root).words.map((w: { surface: string }) => w.surface)).toEqual(["港南店", "Zendesk"]);
    }));

    it.effect("溜まりに無い語を forget すると「溜まりにありません: <語>」で失敗し、溜まりのファイルはバイト列まで変わらない", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      writePool(root, POOL);
      const before = readFileSync(vocabularyPoolPath(root), "utf8");
      const deps = dependencies(root);

      const result = yield* Effect.result(runCli(["vocab", "forget", "新宿店"]).pipe(Effect.provide(deps.layer)));

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(failureMessage(result.failure)).toBe("溜まりにありません: 新宿店");
      expect(readFileSync(vocabularyPoolPath(root), "utf8")).toBe(before);
      expect(readdirSync(root).filter((name) => name.includes("vocabulary"))).toEqual(["vocabulary.json"]);
    }));

    it.effect("forget は正規化では照合しない: 大小・全角が違う表記は溜まりに無い語として失敗し、溜まりは変わらない", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      writePool(root, POOL);
      const before = readFileSync(vocabularyPoolPath(root), "utf8");

      const result = yield* Effect.result(runCli(["vocab", "forget", "zendesk"]).pipe(Effect.provide(dependencies(root).layer)));

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(failureMessage(result.failure)).toBe("溜まりにありません: zendesk");
      expect(readFileSync(vocabularyPoolPath(root), "utf8")).toBe(before);
    }));

    it.effect("溜まりのファイルが無いときの forget は「溜まりにありません」で失敗し、ファイルを作らない", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;

      const result = yield* Effect.result(runCli(["vocab", "forget", "港南店"]).pipe(Effect.provide(dependencies(root).layer)));

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(failureMessage(result.failure)).toBe("溜まりにありません: 港南店");
      expect(existsSync(vocabularyPoolPath(root))).toBe(false);
    }));

    it.effect("溜まりのファイルが壊れているとき、list も forget も既存の警告と同じ文言で失敗し、forget はファイルを書き換えない（空の溜まりとして成功しない）", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      writeFileSync(vocabularyPoolPath(root), "{壊れた");

      for (const args of [["vocab", "list"], ["vocab", "forget", "港南店"]]) {
        const deps = dependencies(root);
        const result = yield* Effect.result(runCli(args).pipe(Effect.provide(deps.layer)));
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isSuccess(result)) return;
        expect(failureMessage(result.failure)).toMatch(/^語彙の溜まりを使えません（vocabulary\.json）: ./);
        expect(deps.stdout).toEqual([]);
      }
      expect(readFileSync(vocabularyPoolPath(root), "utf8")).toBe("{壊れた");
    }));

    it.effect("vocab サブコマンドはサーバーを使わない（待受けを開かず、配信も作らない）", () => Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      writePool(root, POOL);
      const fake = fakeListener();
      external.openListener.mockImplementation(fake.open);
      const deps = dependencies(root);

      yield* runCli(["vocab", "list"]).pipe(Effect.provide(deps.layer));
      yield* runCli(["vocab", "forget", "港南店"]).pipe(Effect.provide(deps.layer));

      expect(fake.events).toEqual([]);
      expect(fake.published).toEqual([]);
    }));
  });

  describe("review", () => {
    const embedded = (html: string) => {
      const match = new RegExp(`<script type="application/json" id="${REVIEW_LOG_ELEMENT_ID}">([\\s\\S]*?)</script>`).exec(html);
      return match === null ? null : (JSON.parse(match[1]!) as unknown[]);
    };
    const logOf = (session: string) =>
      readFileSync(join(session, "log.jsonl"), "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as unknown);
    const snapshotExceptHtml = (session: string) =>
      Object.fromEntries(readdirSync(session).filter((f) => f !== "map.html").sort().map((f) => [f, readFileSync(join(session, f), "utf8")]));

    it.effect("引数を省略すると、log.jsonl を持つ最新のセッションの map.html を確認なしで上書きし、そのパスだけを 1 行に出す", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      const { session } = yield* played(deps);
      writeFileSync(join(session, "map.html"), "古い");

      yield* runCli(["review"]).pipe(Effect.provide(deps.layer));

      expect(deps.stdout.join("")).toBe(`${join(session, "map.html")}\n`);
      expect(deps.stderr).toEqual([]);
      const html = readFileSync(join(session, "map.html"), "utf8");
      expect(html).not.toBe("古い");
      expect(embedded(html)).toEqual(logOf(session));
    }));

    it.effect("ログのない、より新しいフォルダがあっても、ログのある最新のセッションを対象にする", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      const { session } = yield* played(deps);
      rmSync(join(session, "map.html"));
      const empty = join(dir, "9999-12-31T00-00-00.000Z");
      mkdirSync(empty);

      yield* runCli(["review"]).pipe(Effect.provide(deps.layer));

      expect(deps.stdout.join("")).toBe(`${join(session, "map.html")}\n`);
      expect(existsSync(join(session, "map.html"))).toBe(true);
      expect(readdirSync(empty)).toEqual([]);
    }));

    it.effect("相対パスで渡したフォルダも受け、最新ではなくそのフォルダに書き、出力は絶対パスにする", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      const first = yield* played(deps);
      const oldDir = join(dir, "2000-01-01T00-00-00.000Z");
      renameSync(first.session, oldDir);
      const second = yield* played(deps);
      expect(second.session).not.toBe(oldDir);
      rmSync(join(oldDir, "map.html"));
      rmSync(join(second.session, "map.html"));

      yield* runCli(["review", relative(process.cwd(), oldDir)]).pipe(Effect.provide(deps.layer));

      expect(deps.stdout.join("")).toBe(`${join(oldDir, "map.html")}\n`);
      expect(existsSync(join(oldDir, "map.html"))).toBe(true);
      expect(existsSync(join(second.session, "map.html"))).toBe(false);
    }));

    it.effect("絶対パスで渡したフォルダも受ける", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      const { session } = yield* played(deps);
      rmSync(join(session, "map.html"));

      yield* runCli(["review", session]).pipe(Effect.provide(deps.layer));

      expect(deps.stdout.join("")).toBe(`${join(session, "map.html")}\n`);
      expect(existsSync(join(session, "map.html"))).toBe(true);
    }));

    it.effect("map.html 以外（md・json・drawnix・png・export.json・log.jsonl）は書き直さず、ファイルも増やさない。撮影もしない", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      const { session } = yield* played(deps);
      const capturesBefore = deps.captures.length;
      const before = snapshotExceptHtml(session);
      expect(Object.keys(before)).toEqual(expect.arrayContaining(["export.json", "log.jsonl", "map.md", "map.json", "map.drawnix", "map.png"]));

      yield* runCli(["review"]).pipe(Effect.provide(deps.layer));

      expect(snapshotExceptHtml(session)).toEqual(before);
      expect(deps.captures).toHaveLength(capturesBefore);
    }));

    it.effect("サーバーにつながず、進行中のセッションでも、その時点の log.jsonl をそのまま読んで作る", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      const { session } = yield* played(deps);
      appendFileSync(join(session, "log.jsonl"), JSON.stringify({ type: "進行中の行", at: "2026-10-01T00:00:00.000Z" }) + "\n");
      external.openListener.mockClear();

      yield* runCli(["review"]).pipe(Effect.provide(deps.layer));

      expect(external.openListener).not.toHaveBeenCalled();
      const events = embedded(readFileSync(join(session, "map.html"), "utf8"));
      expect(events).toEqual(logOf(session));
      expect(events).toContainEqual({ type: "進行中の行", at: "2026-10-01T00:00:00.000Z" });
    }));

    it.effect("ポートの設定を読まない。不正な LIVE_MINDMAP_PORT でも成功し、map.html を書いて絶対パスを出す", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const { session } = yield* played(dependencies(dir));
      rmSync(join(session, "map.html"));
      const deps = dependencies(dir, "ポートではない");

      yield* runCli(["review"]).pipe(Effect.provide(deps.layer));

      expect(deps.stdout.join("")).toBe(`${join(session, "map.html")}\n`);
      expect(embedded(readFileSync(join(session, "map.html"), "utf8"))).toEqual(logOf(session));
    }));

    it.effect("存在しないフォルダは、何も書かず、そのパスを含む MissingSessionLog で失敗する", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      const missing = join(dir, "ない");

      const result = yield* Effect.result(runCli(["review", missing]).pipe(Effect.provide(deps.layer)));

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(result.failure).toMatchObject({ _tag: "MissingSessionLog", path: join(missing, "log.jsonl") });
      expect(deps.stdout).toEqual([]);
      expect(existsSync(missing)).toBe(false);
    }));

    it.effect("log.jsonl が無いフォルダは、何も書かず、そのパスを含む MissingSessionLog で失敗する", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      const { session } = yield* played(deps);
      rmSync(join(session, "log.jsonl"));
      rmSync(join(session, "map.html"));

      const result = yield* Effect.result(runCli(["review", session]).pipe(Effect.provide(deps.layer)));

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(result.failure).toMatchObject({ _tag: "MissingSessionLog", path: join(session, "log.jsonl") });
      expect(deps.stdout).toEqual([]);
      expect(existsSync(join(session, "map.html"))).toBe(false);
    }));

    it.effect("ビルドが失敗したら、map.html を書き出せませんでした: <理由> の CommandFailed で失敗し、何も書かない", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      const { session } = yield* played(deps);
      rmSync(join(session, "map.html"));
      deps.reviewFailure.error = new ReviewPageFailed({ message: "ビルドに失敗" });

      const result = yield* Effect.result(runCli(["review"]).pipe(Effect.provide(deps.layer)));

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(result.failure).toMatchObject({ _tag: "CommandFailed", message: "map.html を書き出せませんでした: ビルドに失敗" });
      expect(deps.stdout).toEqual([]);
      expect(existsSync(join(session, "map.html"))).toBe(false);
    }));

    it.effect("ログに壊れた行があれば、BrokenLogLine を伝播し、前の map.html を変えない", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      const { session } = yield* played(deps);
      writeFileSync(join(session, "map.html"), "前の内容");
      appendFileSync(join(session, "log.jsonl"), "{壊れた行\n");

      const result = yield* Effect.result(runCli(["review"]).pipe(Effect.provide(deps.layer)));

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(result.failure).toMatchObject({ _tag: "BrokenLogLine", path: join(session, "log.jsonl"), kind: "json" });
      expect(deps.stdout).toEqual([]);
      expect(readFileSync(join(session, "map.html"), "utf8")).toBe("前の内容");
    }));

    describe("録音があるセッション", () => {
      const withRecordings = (session: string, ...names: string[]) => {
        for (const name of names) writeFileSync(join(session, name), "録音");
      };

      it.effect("map.html、map-audio.html の順に書いてそのパスを出し、mix は セッションのフォルダを読んで一時の出力先に書く。map-audio.html には mix の出力が埋め込まれる", () => Effect.gen(function* () {
        const dir = yield* temporaryDirectory;
        const deps = dependencies(dir);
        const { session } = yield* played(deps);
        withRecordings(session, "相手.m4a", "自分.m4a");

        yield* runCli(["review"]).pipe(Effect.provide(deps.layer));

        expect(deps.stdout.join("")).toBe(`${join(session, "map.html")}\n${join(session, "map-audio.html")}\n`);
        expect(deps.stderr).toEqual([]);
        expect(deps.mix.calls).toHaveLength(1);
        expect(deps.mix.calls[0]!.session).toBe(session);
        expect(deps.mix.calls[0]!.track).toBeUndefined();
        expect(dirname(deps.mix.calls[0]!.out)).not.toBe(session);
        const audioHtml = readFileSync(join(session, "map-audio.html"), "utf8");
        expect(embeddedAudio(audioHtml)).toEqual(FAKE_MIX_BYTES);
        expect(embedded(audioHtml)).toEqual(logOf(session));
        const plainHtml = readFileSync(join(session, "map.html"), "utf8");
        expect(embeddedAudio(plainHtml)).toBeNull();
        expect(embedded(plainHtml)).toEqual(logOf(session));
      }));

      it.effect("`自分` だけの録音（自分-2.m4a）でも map-audio.html を書く", () => Effect.gen(function* () {
        const dir = yield* temporaryDirectory;
        const deps = dependencies(dir);
        const { session } = yield* played(deps);
        withRecordings(session, "自分-2.m4a");

        yield* runCli(["review", session]).pipe(Effect.provide(deps.layer));

        expect(deps.stdout.join("")).toBe(`${join(session, "map.html")}\n${join(session, "map-audio.html")}\n`);
        expect(deps.mix.calls).toHaveLength(1);
      }));

      it.effect("前回の map-audio.html があっても上書きして書き直す（mix の出力先はセッションのフォルダではないので、既にあるファイルで失敗しない）", () => Effect.gen(function* () {
        const dir = yield* temporaryDirectory;
        const deps = dependencies(dir);
        const { session } = yield* played(deps);
        withRecordings(session, "相手.m4a");
        writeFileSync(join(session, "map-audio.html"), "古い");

        yield* runCli(["review"]).pipe(Effect.provide(deps.layer));

        expect(embeddedAudio(readFileSync(join(session, "map-audio.html"), "utf8"))).toEqual(FAKE_MIX_BYTES);
        expect(deps.stderr).toEqual([]);
      }));

      it.effect("mix が失敗しても review は成功（終了コード 0）し、map.html だけを書いてそのパスだけを出す。理由は標準エラーに残し、map-audio.html は作らない", () => Effect.gen(function* () {
        const dir = yield* temporaryDirectory;
        const deps = dependencies(dir);
        const { session } = yield* played(deps);
        withRecordings(session, "相手.m4a", "自分.m4a");
        deps.mix.failure.reason = "録音を混ぜられない";

        yield* runCli(["review"]).pipe(Effect.provide(deps.layer));

        expect(deps.stdout.join("")).toBe(`${join(session, "map.html")}\n`);
        expect(deps.stderr.join("")).toContain("map-audio.html を書き出せませんでした: 録音を混ぜられない");
        expect(existsSync(join(session, "map-audio.html"))).toBe(false);
        expect(embedded(readFileSync(join(session, "map.html"), "utf8"))).toEqual(logOf(session));
      }));

      it.effect("mix が失敗した review は、前回の map-audio.html を消さず、書き直しもしない", () => Effect.gen(function* () {
        const dir = yield* temporaryDirectory;
        const deps = dependencies(dir);
        const { session } = yield* played(deps);
        withRecordings(session, "相手.m4a");
        writeFileSync(join(session, "map-audio.html"), "前回");
        deps.mix.failure.reason = "失敗";

        yield* runCli(["review"]).pipe(Effect.provide(deps.layer));

        expect(readFileSync(join(session, "map-audio.html"), "utf8")).toBe("前回");
      }));

      it.effect("ビルドが失敗したら、録音があっても何も書かず、map.html を書き出せませんでした: <理由> の CommandFailed で失敗する（map-audio.html も無い）", () => Effect.gen(function* () {
        const dir = yield* temporaryDirectory;
        const deps = dependencies(dir);
        const { session } = yield* played(deps);
        rmSync(join(session, "map.html"));
        withRecordings(session, "相手.m4a");
        deps.reviewFailure.error = new ReviewPageFailed({ message: "ビルドに失敗" });

        const result = yield* Effect.result(runCli(["review"]).pipe(Effect.provide(deps.layer)));

        expect(Result.isFailure(result)).toBe(true);
        if (Result.isSuccess(result)) return;
        expect(result.failure).toMatchObject({ _tag: "CommandFailed", message: "map.html を書き出せませんでした: ビルドに失敗" });
        expect(deps.stdout).toEqual([]);
        expect(existsSync(join(session, "map.html"))).toBe(false);
        expect(existsSync(join(session, "map-audio.html"))).toBe(false);
      }));

      it.effect("ログに壊れた行があれば、録音があっても失敗し、mix を呼ばず、何も書かない", () => Effect.gen(function* () {
        const dir = yield* temporaryDirectory;
        const deps = dependencies(dir);
        const { session } = yield* played(deps);
        rmSync(join(session, "map.html"));
        withRecordings(session, "相手.m4a");
        appendFileSync(join(session, "log.jsonl"), "{壊れた行\n");

        const result = yield* Effect.result(runCli(["review"]).pipe(Effect.provide(deps.layer)));

        expect(Result.isFailure(result)).toBe(true);
        if (Result.isSuccess(result)) return;
        expect(result.failure).toMatchObject({ _tag: "BrokenLogLine", path: join(session, "log.jsonl"), kind: "json" });
        expect(deps.mix.calls).toEqual([]);
        expect(deps.stdout).toEqual([]);
        expect(existsSync(join(session, "map.html"))).toBe(false);
        expect(existsSync(join(session, "map-audio.html"))).toBe(false);
      }));
    });

    describe("--self-only", () => {
      const SELF_FILE = "map-audio-自分.html";
      const withRecordings = (session: string, ...names: string[]) => {
        for (const name of names) writeFileSync(join(session, name), "録音");
      };
      const snapshot = (session: string) =>
        Object.fromEntries(
          readdirSync(session, { withFileTypes: true })
            .filter((e) => e.isFile() && e.name !== SELF_FILE)
            .map((e) => [e.name, `${statSync(join(session, e.name)).mtimeMs}:${readFileSync(join(session, e.name)).toString("base64")}`]),
        );

      it.effect("map-audio-自分.html だけを書いてそのパスを 1 行出し、mix には `自分` だけの指定を渡す。他のファイル（map.html・map-audio.html を含む）は中身も更新日時も変えない", () => Effect.gen(function* () {
        const dir = yield* temporaryDirectory;
        const deps = dependencies(dir);
        const { session } = yield* played(deps);
        withRecordings(session, "相手.m4a", "自分.m4a");
        writeFileSync(join(session, "map.html"), "既存の map");
        writeFileSync(join(session, "map-audio.html"), "既存の map-audio");
        const before = snapshot(session);
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));

        yield* runCli(["review", "--self-only"]).pipe(Effect.provide(deps.layer));

        expect(deps.stdout.join("")).toBe(`${join(session, SELF_FILE)}\n`);
        expect(deps.stderr).toEqual([]);
        expect(deps.mix.calls).toHaveLength(1);
        expect(deps.mix.calls[0]!.session).toBe(session);
        expect(deps.mix.calls[0]!.track).toBe("自分");
        const html = readFileSync(join(session, SELF_FILE), "utf8");
        expect(embeddedAudio(html)).toEqual(FAKE_MIX_BYTES);
        expect(embedded(html)).toEqual(logOf(session));
        expect(readFileSync(join(session, "map.html"), "utf8")).toBe("既存の map");
        expect(readFileSync(join(session, "map-audio.html"), "utf8")).toBe("既存の map-audio");
        expect(snapshot(session)).toEqual(before);
      }));

      it.effect("録音が無ければ「自分の録音がありません」の CommandFailed で失敗し、mix を呼ばず、何も書かない", () => Effect.gen(function* () {
        const dir = yield* temporaryDirectory;
        const deps = dependencies(dir);
        const { session } = yield* played(deps);
        const before = snapshot(session);

        const result = yield* Effect.result(runCli(["review", "--self-only"]).pipe(Effect.provide(deps.layer)));

        expect(Result.isFailure(result)).toBe(true);
        if (Result.isSuccess(result)) return;
        expect(result.failure).toMatchObject({ _tag: "CommandFailed" });
        expect((result.failure as { message: string }).message).toContain("自分の録音がありません");
        expect(deps.mix.calls).toEqual([]);
        expect(deps.stdout).toEqual([]);
        expect(existsSync(join(session, SELF_FILE))).toBe(false);
        expect(snapshot(session)).toEqual(before);
      }));

      it.effect("相手の録音だけ（自分*.m4a が無い）でも失敗し、mix を呼ばず、何も書かない", () => Effect.gen(function* () {
        const dir = yield* temporaryDirectory;
        const deps = dependencies(dir);
        const { session } = yield* played(deps);
        withRecordings(session, "相手.m4a", "相手-2.m4a");

        const result = yield* Effect.result(runCli(["review", "--self-only"]).pipe(Effect.provide(deps.layer)));

        expect(Result.isFailure(result)).toBe(true);
        if (Result.isSuccess(result)) return;
        expect(result.failure).toMatchObject({ _tag: "CommandFailed" });
        expect((result.failure as { message: string }).message).toContain("自分の録音がありません");
        expect(deps.mix.calls).toEqual([]);
        expect(deps.stdout).toEqual([]);
        expect(existsSync(join(session, SELF_FILE))).toBe(false);
      }));

      it.effect("`自分-2.m4a` だけでも書く", () => Effect.gen(function* () {
        const dir = yield* temporaryDirectory;
        const deps = dependencies(dir);
        const { session } = yield* played(deps);
        withRecordings(session, "自分-2.m4a");

        yield* runCli(["review", "--self-only"]).pipe(Effect.provide(deps.layer));

        expect(deps.stdout.join("")).toBe(`${join(session, SELF_FILE)}\n`);
        expect(deps.mix.calls.map((c) => c.track)).toEqual(["自分"]);
      }));

      it.effect("mix が失敗したら CommandFailed で失敗し、何も出さず、前回の map-audio-自分.html も変えない", () => Effect.gen(function* () {
        const dir = yield* temporaryDirectory;
        const deps = dependencies(dir);
        const { session } = yield* played(deps);
        withRecordings(session, "相手.m4a", "自分.m4a");
        writeFileSync(join(session, SELF_FILE), "前回");
        const before = snapshot(session);
        deps.mix.failure.reason = "録音を混ぜられない";

        const result = yield* Effect.result(runCli(["review", "--self-only"]).pipe(Effect.provide(deps.layer)));

        expect(Result.isFailure(result)).toBe(true);
        if (Result.isSuccess(result)) return;
        expect(result.failure).toMatchObject({ _tag: "CommandFailed" });
        expect((result.failure as { message: string }).message).toContain("録音を混ぜられない");
        expect(deps.stdout).toEqual([]);
        expect(readFileSync(join(session, SELF_FILE), "utf8")).toBe("前回");
        expect(snapshot(session)).toEqual(before);
      }));

      it.effect("既にある map-audio-自分.html は確認せずに上書きする", () => Effect.gen(function* () {
        const dir = yield* temporaryDirectory;
        const deps = dependencies(dir);
        const { session } = yield* played(deps);
        withRecordings(session, "自分.m4a");
        writeFileSync(join(session, SELF_FILE), "古い");

        yield* runCli(["review", "--self-only"]).pipe(Effect.provide(deps.layer));

        expect(embeddedAudio(readFileSync(join(session, SELF_FILE), "utf8"))).toEqual(FAKE_MIX_BYTES);
      }));

      it.effect("位置引数のフォルダと一緒に渡すと、そのフォルダを対象にする", () => Effect.gen(function* () {
        const dir = yield* temporaryDirectory;
        const deps = dependencies(dir);
        const { session } = yield* played(deps);
        withRecordings(session, "自分.m4a");

        yield* runCli(["review", session, "--self-only"]).pipe(Effect.provide(deps.layer));

        expect(deps.stdout.join("")).toBe(`${join(session, SELF_FILE)}\n`);
        expect(deps.mix.calls[0]!.session).toBe(session);
      }));
    });

    describe("録音が無いセッション", () => {
      it.effect("map.html だけを書き、mix を呼ばず、標準エラーに map-audio の理由を出さない。録音ではない名前のファイル・サブフォルダの中の m4a は録音と数えない", () => Effect.gen(function* () {
        const dir = yield* temporaryDirectory;
        const deps = dependencies(dir);
        const { session } = yield* played(deps);
        rmSync(join(session, "map.html"));
        writeFileSync(join(session, "メモ.m4a"), "録音ではない名前");
        writeFileSync(join(session, "相手.txt"), "拡張子が違う");
        mkdirSync(join(session, "相手"));
        writeFileSync(join(session, "相手", "x.m4a"), "サブフォルダの中");
        deps.mix.failure.reason = "呼ばれたら理由が出る";

        yield* runCli(["review"]).pipe(Effect.provide(deps.layer));

        expect(deps.stdout.join("")).toBe(`${join(session, "map.html")}\n`);
        expect(deps.mix.calls).toEqual([]);
        expect(deps.stderr).toEqual([]);
        expect(existsSync(join(session, "map-audio.html"))).toBe(false);
      }));
    });

    it.effect("引数を省略してセッションが 1 つも無ければ、何も書かず、タグ付きの失敗にする", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);

      const result = yield* Effect.result(runCli(["review"]).pipe(Effect.provide(deps.layer)));

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(result.failure).toMatchObject({ _tag: "NoSavedSession" });
      expect(deps.stdout).toEqual([]);
      expect(readdirSync(dir)).toEqual([]);
    }));
  });

  describe("保存先に通常ファイルがあるとき", () => {
    it.effect("セッションと通常ファイルが混在しても、restore は最新の有効なセッションを処理する", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      const { session } = yield* played(deps);
      writeFileSync(join(dir, "9999-12-31T00-00-00.000Z"), "");

      yield* runCli(["restore"]).pipe(Effect.provide(deps.layer));

      expect(deps.stdout.join("")).toContain(session);
    }));

    it.effect("保存先の直下が通常ファイルだけなら、export は NoSavedSession になる", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      writeFileSync(join(dir, "9999-12-31T00-00-00.000Z"), "");

      const result = yield* Effect.result(runCli(["export"]).pipe(Effect.provide(deps.layer)));

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(result.failure).toMatchObject({ _tag: "NoSavedSession" });
      expect(deps.stdout).toEqual([]);
    }));

    it.effect("保存先そのものが通常ファイルなら、export は NoSavedSession になる", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const file = join(dir, "sessions-file");
      writeFileSync(file, "");
      const deps = dependencies(file);

      const result = yield* Effect.result(runCli(["export"]).pipe(Effect.provide(deps.layer)));

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(result.failure).toMatchObject({ _tag: "NoSavedSession", sessionsDir: file });
      expect(deps.stdout).toEqual([]);
    }));

    it.effect("review に通常ファイルを渡すと、MissingSessionLog になる", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const file = join(dir, "plain-file");
      writeFileSync(file, "");
      const deps = dependencies(dir);

      const result = yield* Effect.result(runCli(["review", file]).pipe(Effect.provide(deps.layer)));

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(result.failure).toMatchObject({ _tag: "MissingSessionLog", path: join(file, "log.jsonl") });
    }));

    it.effect("eval に通常ファイルを渡すと、MissingRunExport になる", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const file = join(dir, "plain-file");
      writeFileSync(file, "");
      const deps = dependencies(dir);

      const result = yield* Effect.result(runCli(["eval", file]).pipe(Effect.provide(deps.layer)));

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(result.failure).toMatchObject({ _tag: "MissingRunExport" });
    }));
  });

  describe("ブラウザへの配信", () => {
    it.live("反映のたびに WebSocket へマップが届き、再生の終了で差分更新とローカルモードが解除される。標準出力は変わらない", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      const listening = yield* Deferred.make<number>();
      const http = external.realHttp.current!;
      external.openListener.mockImplementation((port: number) =>
        Effect.tap(http.openListener(port), (context) => Effect.flatMap(portOf(Context.get(context, HttpServer.HttpServer).address), (p) => Deferred.succeed(listening, p))));

      const received: Snapshot[] = [];
      const frames: ViewerFrame[] = [];
      let firstReceived: () => void = () => {};
      const first = new Promise<void>((resolve) => (firstReceived = resolve));
      let n = 0;
      external.openClaudeUpdater.mockReturnValue({
        update: () =>
          Effect.promise(() => first).pipe(
            Effect.map(() => ({ ops: script[n++] ?? [] })),
          ),
        close: () => {},
      });

      const playing = yield* runCli(["play", fixture]).pipe(Effect.provide(deps.layer), Effect.forkChild);
      const port = yield* Deferred.await(listening);
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      yield* Effect.addFinalizer(() => Effect.sync(() => ws.close()));
      ws.addEventListener("message", (e) => {
        const frame = JSON.parse(String(e.data)) as ViewerFrame;
        frames.push(frame);
        if (frame.type === "snapshot") {
          received.push(frame.snapshot);
          firstReceived();
        }
      });
      yield* Fiber.join(playing);
      const deadline = Date.now() + 5_000;
      while (!frames.some((f) => "type" in f && f.type === "diff-update" && f.state === null)
        || frames.filter((f) => "type" in f && f.type === "session-mode").length < 2) {
        if (Date.now() >= deadline) return yield* Effect.die("再生終了時の diff-update と session-mode の解除が届きません");
        yield* Effect.sleep(10);
      }
      const diffs = frames.filter((f) => "type" in f && f.type === "diff-update");
      expect(diffs[0]?.state).toEqual({ status: "running" });
      expect(diffs.at(-1)?.state).toBe(null);
      expect(frames.filter((f) => "type" in f && f.type === "session-mode")).toEqual([
        { type: "session-mode", local: false }, { type: "session-mode", local: false },
      ]);

      expect(received.map((s) => s.nodes.length)).toEqual([1, 2, 3, 4]);
      expect(received[0]!.nodes.map((x) => x.kind)).toEqual(["会議"]);
      const last = received.at(-1)!;
      expect(last.nodes.map((x) => x.text)).toEqual(["short", "採用", "面接は何回か", "2 回にする"]);
      expect(last.nodes.find((x) => x.kind === "論点")).toMatchObject({ pointStatus: "決定済み" });
      expect(received.map((s) => s.round)).toEqual([0, 1, 2, 3]);
      expect(received[0]!.changes).toEqual([]);
      expect(received[1]!.changes).toEqual([
        { round: 1, at: 9.8, change: "追加", node: "n1", kind: "議題", text: "採用" },
      ]);
      expect(received[2]!.changes).toEqual([
        ...received[1]!.changes,
        { round: 2, at: 19.2, change: "追加", node: "n2", kind: "論点", text: "面接は何回か" },
      ]);
      expect(last.changes).toEqual([
        ...received[2]!.changes,
        { round: 3, at: 28, change: "決定済み化", node: "n2", kind: "論点", text: "面接は何回か" },
        { round: 3, at: 28, change: "追加", node: "n3", kind: "決定", text: "2 回にする" },
      ]);
      const n1 = last.nodes.find((x) => x.id === "n1")!;
      const r1 = last.remarks.find((r) => r.id === n1.evidence[0])!;
      expect(r1).toMatchObject({ start: 0.5, end: 9.8, text: "今日は採用の進め方を決めます" });
      expect(["自分", "相手"]).toContain(r1.track);
      for (const node of last.nodes) for (const id of node.evidence) expect(last.remarks.some((r) => r.id === id)).toBe(true);
      expect(deps.stdout.join("")).toMatch(/^([^\n]+\n){5}$/);
    }));

    it.effect("失敗した反映（マップが変わらない）ではスナップショットを送らない", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      const fake = fakeListener();
      external.openListener.mockImplementation(fake.open);
      let n = 0;
      external.openClaudeUpdater.mockReturnValue({
        update: () => Effect.suspend(() =>
          n++ === 0 ? Effect.fail({ _tag: "FakeUpdateFailed", message: "失敗" }) : Effect.succeed({ ops: [] as Op[] })),
        close: () => {},
      });

      yield* runCli(["play", fixture]).pipe(Effect.provide(deps.layer));

      expect(n).toBe(3);
      expect(fake.published.map((s) => s.nodes.length)).toEqual([1, 1, 1]);
      expect(fake.published.map((s) => s.round)).toEqual([0, 1, 2]);
    }));

    it.effect("再生が終わると配信を閉じる", () => Effect.gen(function* () {
      const dir = yield* temporaryDirectory;
      const deps = dependencies(dir);
      const fake = fakeListener();
      external.openListener.mockImplementation(fake.open);

      yield* runCli(["play", fixture]).pipe(Effect.provide(deps.layer));

      expect(fake.published.length).toBeGreaterThan(0);
      expect(fake.events).toEqual(["drained", "closed"]);
    }));
  });
});
