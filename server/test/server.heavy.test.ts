import { readyManagedDeps, withFakeClaude } from "./fixtures/readyManagedDeps.ts";
import { unusedApple } from "./fixtures/appleIntelligence.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeHttpClient, NodeServices } from "@effect/platform-node";
import { describe, expect, it, vi } from "@effect/vitest";
import { ConfigProvider, Console, Effect, Layer } from "effect";
import { MapCapture } from "../src/capture.ts";
import { runCli } from "../src/cli.ts";
import type { DiffInput, Op, Snapshot, CaptionsFrame } from "../src/core/index.ts";
import { HELPER_RUN_STDERR_TAIL_LINES } from "../src/core/index.ts";
import { HELPER_STOP_TIMEOUT_MS } from "../src/helpers.ts";
import { ReviewBuild } from "../src/review.ts";
import { realLayers } from "../src/server.ts";
import { embeddedAudio, fakeAudioMix, FAKE_MIX_BYTES } from "./fixtures/audioMix.ts";
import { fakeExportServices, FAKE_TEMPLATE } from "./fixtures/exportServices.ts";
import { fakeScreenJpeg } from "./fixtures/screenJpeg.ts";
import { startedServer } from "./fixtures/startedServer.ts";
import { updaterLayer } from "./fixtures/sessionLayers.ts";

const fakeHelper = join(import.meta.dirname, "fixtures/fake-helper.ts");
const APPS = [{ bundleID: "us.zoom.xos", name: "zoom.us" }];
const remark = (track: "自分" | "相手", start: number, end: number, text: string) => ({ type: "remark", track, start, end, text, duplicate: false });

type Script = {
  apps: unknown;
  events: unknown[];
  failRun?: { stderr: string; code: number };
  ignoreSigterm?: boolean;
  unexpectedExit?: { afterMs: number; code?: number; signal?: NodeJS.Signals };
  stderrLines?: string[];
};
type HelperRecord =
  | { type: "run"; argv: string[]; pid: number; attempt: number }
  | { type: "solo"; argv: string[]; pid: number; attempt: number }
  | { type: "connection" }
  | { type: "signal"; signal: string }
  | { type: "unexpectedExit"; code?: number; signal?: string };

const setup = (initial: Partial<Script> = {}, stopTimeoutMs?: number) =>
  Effect.gen(function* () {
  const dir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "live-mindmap-")));
  const sessionsDir = join(dir, "sessions");
  const scriptPath = join(dir, "script.json");
  const recordPath = join(dir, "record.jsonl");
  const writeScript = (script: Partial<Script> = {}) =>
    writeFileSync(scriptPath, JSON.stringify({ apps: APPS, events: [{ type: "speaker-off", start: 0, reason: "モデルなし" }, remark("相手", 1, 5, "採用の面接について")], ...script } satisfies Script));
  writeScript(initial);
  writeFileSync(recordPath, "");
  const records = (): HelperRecord[] =>
    readFileSync(recordPath, "utf8").split("\n").filter((l) => l !== "").map((l) => JSON.parse(l));

  const calls: DiffInput[] = [];
  const updater = (input: DiffInput) =>
    Effect.sync(() => {
      calls.push(input);
      const ops: Op[] = calls.length === 1 ? [{ op: "add", ref: "t1", parent: "root", kind: "議題", text: "採用", evidence: input.fresh.map((u) => u.id) }] : [];
      return { ops };
    });
  const options = {
    port: 0,
    depsDir: join(dir, "deps"),
    sessionsDir,
    prepareUpdater: () => Effect.succeed({ layer: updaterLayer(updater) }),
    helper: { command: process.execPath, args: [fakeHelper, scriptPath, recordPath] },
  };
  const stderr: string[] = [];
  const stderrConsole: Console.Console = { ...console, error: (...args: unknown[]) => { stderr.push(args.map(String).join(" ") + "\n"); } };
  const layers = realLayers(options, fakeExportServices());
  const server = yield* startedServer(options, { ...layers, managedDeps: withFakeClaude(layers.managedDeps) }).pipe(
    Effect.provideService(Console.Console, stderrConsole),
    (e) => (stopTimeoutMs === undefined ? e : Effect.provideService(e, HELPER_STOP_TIMEOUT_MS, stopTimeoutMs)),
  );

  const out: string[] = [];
  const consoleService: Console.Console = {
    ...console,
    log: (...args: unknown[]) => { out.push(args.map(String).join(" ") + "\n"); },
  };
  const cliLayer = Layer.mergeAll(readyManagedDeps,
    NodeServices.layer, unusedApple,
    NodeHttpClient.layerUndici,
    ConfigProvider.layer(ConfigProvider.fromEnvRecord({ LIVE_MINDMAP_SESSIONS: sessionsDir, LIVE_MINDMAP_PORT: String(server.port) })),
    Layer.succeed(Console.Console, consoleService),
    Layer.succeed(MapCapture, MapCapture.of({
      capture: (_snapshot: Snapshot, path: string) => Effect.sync(() => writeFileSync(path, "")),
    })),
    Layer.succeed(ReviewBuild, ReviewBuild.of({ build: Effect.succeed(FAKE_TEMPLATE) })),
    fakeAudioMix().layer,
    fakeScreenJpeg().layer,
  );
  const runOnce = (argv: string[]) =>
    Effect.suspend(() => {
      out.length = 0;
      return runCli(argv).pipe(Effect.provide(cliLayer), Effect.map(() => out.join("")));
    });
  const cli = (...argv: string[]) => runOnce(argv).pipe(Effect.orDie);
  const cliFailure = (...argv: string[]) =>
    runOnce(argv).pipe(
      Effect.flip,
      Effect.map((e) => (e instanceof Error ? e.message : String(e))),
    );
  const sessionDirs = () =>
    Effect.promise(async () => (existsSync(sessionsDir) ? (await readdir(sessionsDir)).sort().map((d) => join(sessionsDir, d)) : []));
  return { server, cli, cliFailure, calls, writeScript, records, sessionDirs, sessionsDir, stderr };
  });

const connect = (port: number) =>
  Effect.gen(function* () {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const received: Snapshot[] = [];
  const captions: CaptionsFrame[] = [];
  ws.addEventListener("message", (e) => {
    const frame = JSON.parse(String(e.data));
    if (frame.type === "captions") captions.push(frame);
    else if (frame.type === "snapshot") received.push(frame.snapshot);
  });
  yield* Effect.acquireRelease(Effect.void, () => Effect.sync(() => ws.close()));
  yield* Effect.promise(
    () =>
      new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve());
        ws.addEventListener("error", () => reject(new Error("接続できない")));
      }),
  );
  return { ws, received, captions };
  });

const logEvents = (dir: string) =>
  Effect.promise(async () => (await readFile(join(dir, "log.jsonl"), "utf8")).split("\n").filter((l) => l !== "").map((l) => JSON.parse(l)));

const waitFor = (fn: () => void, options?: { timeout: number }) => Effect.promise(() => vi.waitFor(fn, options));

describe("Helpers の実物 Layer の契約（本物の子プロセス・HTTP・WebSocket。CT-TEST-SPLIT）", () => {
  it.live("未知イベントは起動ごと・typeごとに一度知らせ、再起動をまたいで同じ会議の発言を受け取る", () =>
    Effect.gen(function* () {
      const { cli, records, sessionDirs, stderr, writeScript } = yield* setup({ events: [
        { type: "speaker-off", start: 0, reason: "モデルなし" },
        { type: "heartbeat" },
        remark("相手", 1, 2, "最初の発言"),
        { type: "heartbeat" },
        { type: "future-status" },
        remark("自分", 3, 4, "再起動前の発言"),
      ] });
      yield* cli("start", "--app", "us.zoom.xos", "--title", "未知イベントの会議");
      const [dir] = yield* sessionDirs();
      if (dir === undefined) throw new Error("会議の保存先がない");
      yield* waitFor(() => expect(readFileSync(join(dir, "log.jsonl"), "utf8")).toContain("再起動前の発言"));
      const before = yield* logEvents(dir);
      const noticesBefore = stderr.filter((line) => line.startsWith("ヘルパーの知らないイベント"));
      const runs = records().filter((record) => record.type === "run");
      expect(runs).toHaveLength(1);
      const run = runs[0];
      if (run?.type !== "run") throw new Error("ヘルパーが起動していない");
      expect(before.filter((event) => event.type === "intake-stopped")).toEqual([]);
      expect(before.filter((event) => event.type === "remark").map((event) => event.remark.text)).toEqual([
        "最初の発言", "再起動前の発言",
      ]);

      writeScript({ events: [
        { type: "speaker-off", start: 0, reason: "モデルなし" },
        { type: "heartbeat" },
        { type: "heartbeat" },
        { type: "future-status" },
        remark("相手", 5, 6, "再起動後の発言"),
      ] });
      yield* Effect.sync(() => process.kill(run.pid, "SIGKILL"));
      yield* waitFor(() => expect(readFileSync(join(dir, "log.jsonl"), "utf8")).toContain("再起動後の発言"), { timeout: 10_000 });
      const after = yield* logEvents(dir);
      const noticesAfter = stderr.filter((line) => line.startsWith("ヘルパーの知らないイベント"));
      expect(records().filter((record) => record.type === "run")).toHaveLength(2);
      expect((yield* sessionDirs()).filter((path) => existsSync(join(path, "log.jsonl")))).toEqual([dir]);
      expect(after.filter((event) => event.type === "remark").map((event) => event.remark.text)).toEqual([
        "最初の発言", "再起動前の発言", "再起動後の発言",
      ]);
      expect(after.filter((event) => event.type === "intake-restarted")).toHaveLength(1);
      yield* cli("stop");

      const notice = (type: string) => `ヘルパーの知らないイベント「${type}」を読み飛ばしました。ヘルパーを作り直してください（swift build -c release --package-path helper）\n`;
      expect(noticesBefore).toEqual([notice("heartbeat"), notice("future-status")]);
      expect(noticesAfter).toEqual([
        notice("heartbeat"), notice("future-status"), notice("heartbeat"), notice("future-status"),
      ]);
    }));

  it.live("疎通: cli apps → start → 発言 → stop → export（HTTP・/ws・子プロセスを本物で）", () =>
    Effect.gen(function* () {
      const { server, cli, calls, records, sessionDirs } = yield* setup();

      expect(JSON.parse(yield* cli("apps"))).toEqual(APPS);

      const before = yield* connect(server.port);
      yield* cli("start", "--app", "us.zoom.xos", "--title", "週次");
      yield* waitFor(() => expect(records().filter((r) => r.type === "connection")).toHaveLength(1));
      const runs = records().filter((r) => r.type === "run");
      expect(runs).toHaveLength(1);
      expect(runs[0]!.argv.slice(0, 3)).toEqual(["run", "--app", "us.zoom.xos"]);
      yield* waitFor(() => expect(calls.flatMap((c) => c.fresh)).toHaveLength(1));

      const stdout = yield* cli("stop");

      const [dir] = yield* sessionDirs();
      const paths = [join(dir!, "map.md"), join(dir!, "map.json"), join(dir!, "map.drawnix"), join(dir!, "map.png"), join(dir!, "map.html"), join(dir!, "map-audio.html")];
      expect(stdout.split("\n").filter((l) => l !== "")).toEqual(paths);
      for (const path of paths) expect(existsSync(path)).toBe(true);
      expect(embeddedAudio(readFileSync(paths[5]!, "utf8"))).toEqual(FAKE_MIX_BYTES);
      expect(embeddedAudio(readFileSync(paths[4]!, "utf8"))).toBeNull();
      yield* waitFor(() => expect(before.received.map((s) => s.nodes.length).at(-1)).toBeGreaterThan(1));
      expect(JSON.parse(yield* cli("export", "--format", "json"))).toEqual(JSON.parse(readFileSync(paths[1]!, "utf8")));
    }));

  it.live("疎通: cli solo（app なし）→ 自分の発言だけ → stop で、自分の発言からマップができる（HTTP・/ws・子プロセスを本物で）", () =>
    Effect.gen(function* () {
      const { server, cli, calls, records, sessionDirs } = yield* setup({ events: [remark("自分", 1, 5, "採用の面接について")] });

      const before = yield* connect(server.port);
      yield* cli("solo", "--title", "壁打ち");
      yield* waitFor(() => expect(records().filter((r) => r.type === "connection")).toHaveLength(1));
      expect(records().filter((r) => r.type === "run")).toEqual([]);
      const solos = records().filter((r) => r.type === "solo");
      expect(solos).toHaveLength(1);
      expect(solos[0]!.argv[0]).toBe("solo");
      expect(solos[0]!.argv).not.toContain("--app");
      expect(solos[0]!.argv).not.toContain("--no-screen");
      yield* waitFor(() => expect(calls.flatMap((c) => c.fresh)).toHaveLength(1));

      const stdout = yield* cli("stop");

      const [dir] = yield* sessionDirs();
      const paths = ["map.md", "map.json", "map.drawnix", "map.png", "map.html", "map-audio.html"].map((name) => join(dir!, name));
      expect(stdout.split("\n").filter((l) => l !== "")).toEqual(paths);
      for (const path of paths) expect(existsSync(path)).toBe(true);
      expect(readFileSync(paths[0]!, "utf8")).toContain("採用");
      yield* waitFor(() => expect(before.received.map((s) => s.nodes.length).at(-1)).toBeGreaterThan(1));
    }));

  const STOP_LIMIT_MS = 400;
  it.live(
    "SIGTERM を無視するヘルパーを、stop でも close でも与えた上限の後に SIGKILL で止める",
    () =>
      Effect.gen(function* () {
        const { cli, calls, records, stderr } = yield* setup({ ignoreSigterm: true }, STOP_LIMIT_MS);
        yield* cli("start", "--app", "us.zoom.xos", "--title", "週次");
        yield* waitFor(() => expect(calls.flatMap((c) => c.fresh)).toHaveLength(1));
        const run = records().find((r) => r.type === "run");
        if (run?.type !== "run") throw new Error("ヘルパーが起動していない");

        const startedAt = Date.now();
        const stdout = yield* cli("stop");
        const stopElapsed = Date.now() - startedAt;
        expect(stopElapsed).toBeGreaterThanOrEqual(STOP_LIMIT_MS);
        expect(stopElapsed).toBeLessThan(STOP_LIMIT_MS + 2_000);
        expect(stdout.split("\n").filter((l) => l !== "")).toHaveLength(5);
        expect(() => process.kill(run.pid, 0)).toThrow();
        expect(stderr.some((line) => line.includes("SIGKILL") && line.includes(`${STOP_LIMIT_MS}ms`))).toBe(true);
        expect(stderr.some((line) => line.includes("録音の書き終わりを確認できない"))).toBe(true);

        const { server: server2, cli: cli2, records: records2 } = yield* setup({ ignoreSigterm: true }, STOP_LIMIT_MS);
        yield* cli2("start", "--app", "us.zoom.xos");
        yield* waitFor(() => expect(records2().filter((r) => r.type === "connection")).toHaveLength(1));
        const run2 = records2().find((r) => r.type === "run");
        if (run2?.type !== "run") throw new Error("ヘルパーが起動していない");
        const closeStartedAt = Date.now();

        yield* server2.close;

        const closeElapsed = Date.now() - closeStartedAt;
        expect(closeElapsed).toBeGreaterThanOrEqual(STOP_LIMIT_MS);
        expect(closeElapsed).toBeLessThan(STOP_LIMIT_MS + 2_000);
        expect(() => process.kill(run2.pid, 0)).toThrow();
      }),
    20_000,
  );

  it.live("サーバーが終わるとき、起動していたヘルパーの子プロセスを（プロセスグループごと）残さない", () =>
    Effect.gen(function* () {
      const { server, cli, records } = yield* setup();
      yield* cli("start", "--app", "us.zoom.xos");
      const run = records().find((r) => r.type === "run");
      if (run?.type !== "run") throw new Error("ヘルパーが起動していない");
      expect(() => process.kill(run.pid, 0)).not.toThrow();

      yield* server.close;

      yield* waitFor(() => expect(() => process.kill(run.pid, 0)).toThrow());
      // detached: true で起動したヘルパーは自分のプロセスグループの leader（pgid === pid）になる。
      // 負の pid は「そのプロセスグループ全体」を指す（kill(2)）ので、グループごと残っていないことも確かめる
      expect(() => process.kill(-run.pid, 0)).toThrow();
    }));

  it.live("ヘルパーが起動に失敗すると、start はその stderr の末尾を伝えて失敗し、セッションは開始されない", () =>
    Effect.gen(function* () {
      const { cliFailure } = yield* setup({ failRun: { stderr: "マイクが許可されていません", code: 1 } });

      expect(yield* cliFailure("start", "--app", "us.zoom.xos")).toContain("マイクが許可されていません");
      yield* cliFailure("stop");
    }));

  it.live("予期せぬ終了の 2 つの終わり方（code で終わる・signal で落ちる）を、code・signal・stderrTail の値として読み取れる", () =>
    Effect.gen(function* () {
      const codeLines = Array.from({ length: HELPER_RUN_STDERR_TAIL_LINES + 1 }, (_, i) => `l${i + 1}`);
      const signalLines = ["s1", "s2", "s3"];
      const { cli, sessionDirs } = yield* setup({
        events: [],
        unexpectedExit: { afterMs: 300, code: 1 },
        stderrLines: codeLines,
      });
      yield* cli("start", "--app", "us.zoom.xos", "--title", "週次");
      const [dir] = yield* sessionDirs();
      yield* waitFor(() => expect(readFileSync(join(dir!, "log.jsonl"), "utf8")).toContain("intake-stopped"), { timeout: 10_000 });

      const codeEvents = (yield* logEvents(dir!)).filter((e) => e.type === "intake-stopped");
      expect(codeEvents[0]).toMatchObject({ code: 1, signal: null, stderrTail: codeLines.slice(-HELPER_RUN_STDERR_TAIL_LINES) });

      yield* cli("stop");

      const { cli: cli2, sessionDirs: sessionDirs2 } = yield* setup({
        events: [],
        unexpectedExit: { afterMs: 300, signal: "SIGKILL" },
        stderrLines: signalLines,
      });
      yield* cli2("start", "--app", "us.zoom.xos", "--title", "週次");
      const [dir2] = yield* sessionDirs2();
      yield* waitFor(() => expect(JSON.stringify(readFileSync(join(dir2!, "log.jsonl"), "utf8"))).toContain("intake-stopped"), { timeout: 10_000 });
      const signalEvents = (yield* logEvents(dir2!)).filter((e) => e.type === "intake-stopped");
      expect(signalEvents[0]).toMatchObject({ code: null, signal: "SIGKILL", stderrTail: signalLines });
      yield* cli2("stop");
    }));

  it.live("stop が戻った時点で、2 つの録音が最後まで書かれている", () =>
    Effect.gen(function* () {
      const { cli, sessionDirs, stderr } = yield* setup();
      yield* cli("start", "--app", "us.zoom.xos");

      yield* cli("stop");

      expect(stderr.some((line) => line.includes("録音の書き終わり"))).toBe(false);
      const [dir] = yield* sessionDirs();
      for (const name of ["相手.m4a", "自分.m4a"]) {
        expect(readFileSync(join(dir!, name), "utf8")).toBe("complete");
      }
      expect(existsSync(join(dir!, "map.json"))).toBe(true);
    }));
});
