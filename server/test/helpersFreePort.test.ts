import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { INITIAL_SELF_PAUSE_STATE } from "../src/core/selfPause.ts";
import { CreatePortProbe, HELPER_STOP_TIMEOUT_MS, Helpers, type HelperLaunchOptions } from "../src/helpers.ts";

class FakeProbe {
  listening = false;
  closeCalls = 0;
  onListening: (() => void) | undefined;
  once() {}
  listen(_port: number, _host: string, onListening: () => void) {
    this.onListening = onListening;
  }
  address() {
    return { port: 54321 };
  }
  close(callback?: () => void) {
    this.closeCalls++;
    this.listening = false;
    callback?.();
  }
  assign() {
    this.listening = true;
    this.onListening?.();
  }
}

const probes: FakeProbe[] = [];
const createFakeProbe = () => {
  const probe = new FakeProbe();
  probes.push(probe);
  return probe;
};

const neverSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
  ChildProcessSpawner.make(() => Effect.die("空きポートが決まる前に子プロセスは起動しない")),
);

const launchWhilePortPending = Effect.gen(function* () {
  const helpers = yield* Helpers.pipe(Effect.provide(Helpers.layer({ command: "fake", args: [] }).pipe(Layer.provide(neverSpawner))), Effect.provideService(CreatePortProbe, createFakeProbe));
  const stopRequested = yield* Deferred.make<void>();
  const fiber = yield* Effect.forkChild(Effect.scoped(helpers.launch({ kind: "run", app: "test.app", screen: true, selfPause: INITIAL_SELF_PAUSE_STATE }, stopRequested)));
  yield* Effect.yieldNow;
  const probe = probes.at(-1)!;
  return { fiber, probe };
});

describe("freePort の後始末（Helpers.launch 経由）", () => {
  it.effect("空きポートを探している間に中断されたら、探すための待受けを閉じる", () => Effect.gen(function* () {
    const { fiber, probe } = yield* launchWhilePortPending;
    expect(probe.closeCalls).toBe(0);
    yield* Fiber.interrupt(fiber);
    expect(probe.closeCalls).toBeGreaterThanOrEqual(1);
  }));

  it.effect("中断のあとにポートの割り当てが届いても、待受けは開いたままにならない", () => Effect.gen(function* () {
    const { fiber, probe } = yield* launchWhilePortPending;
    yield* Fiber.interrupt(fiber);
    probe.assign();
    expect(probe.listening).toBe(false);
  }));
});


const spawnedCommand = Effect.fnUntraced(function* (options: HelperLaunchOptions) {
  const spawned = yield* Deferred.make<ChildProcess.StandardCommand>();
  const spawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make((command) => Effect.gen(function* () {
    if (!ChildProcess.isStandardCommand(command)) return yield* Effect.die("helper は単一のコマンドで起動する");
    yield* Deferred.succeed(spawned, command);
    return yield* Effect.never;
  })));
  const helpers = yield* Helpers.pipe(Effect.provide(Helpers.layer({ command: "server-helper", args: ["fixed-arg"] }).pipe(Layer.provide(spawner))), Effect.provideService(CreatePortProbe, createFakeProbe));
  const stopRequested = yield* Deferred.make<void>();
  const fiber = yield* Effect.forkChild(Effect.scoped(helpers.launch(options, stopRequested)));
  yield* Effect.yieldNow;
  probes.at(-1)!.assign();
  return yield* Effect.raceFirst(Deferred.await(spawned), Effect.andThen(Fiber.join(fiber), Effect.die("spawn の観測前に launch が完了した"))).pipe(Effect.ensuring(Fiber.interrupt(fiber)));
});

describe("Helpers.launch の起動オプションを helper の argv に書き出す", () => {
  it.effect.each([
    { name: "既定のライブ", options: { kind: "run", app: "zoom.app", screen: true, selfPause: INITIAL_SELF_PAUSE_STATE }, args: ["run", "--app", "zoom.app"] },
    { name: "録音と原点と休止状態を持つライブ", options: { kind: "run", app: "zoom.app", audio: { dir: "/audio dir", attempt: 2 }, screen: false, origin: "9007199254740993", selfPause: { manual: "pause", basis: "using", lastKnown: "idle", idleFor: 1.5 } }, args: ["run", "--app", "zoom.app", "--audio-dir", "/audio dir", "--audio-index", "2", "--no-screen", "--origin", "9007199254740993", "--self-manual", "pause", "--self-basis", "using", "--self-last-known", "idle", "--self-idle-for", "1.5"] },
    { name: "録音なしで画面を取らないライブ", options: { kind: "run", app: "zoom.app", screen: false, selfPause: INITIAL_SELF_PAUSE_STATE }, args: ["run", "--app", "zoom.app", "--no-screen"] },
    { name: "手動takeと基準idleを持つライブ", options: { kind: "run", app: "zoom.app", screen: true, selfPause: { manual: "take", basis: "idle", lastKnown: "using", idleFor: 0 } }, args: ["run", "--app", "zoom.app", "--self-manual", "take", "--self-basis", "idle", "--self-last-known", "using"] },
    { name: "既定の solo（app も --no-screen も付けない）", options: { kind: "solo", selfPause: INITIAL_SELF_PAUSE_STATE }, args: ["solo"] },
    { name: "録音と原点と休止状態を持つ solo", options: { kind: "solo", audio: { dir: "/audio dir", attempt: 2 }, origin: "9007199254740993", selfPause: { manual: "pause", basis: "using", lastKnown: "idle", idleFor: 1.5 } }, args: ["solo", "--audio-dir", "/audio dir", "--audio-index", "2", "--origin", "9007199254740993", "--self-manual", "pause", "--self-basis", "using", "--self-last-known", "idle", "--self-idle-for", "1.5"] },
    { name: "録画の初回", options: { kind: "transcribe-file", file: "/meeting.m4a", from: {}, audioDir: "/session" }, args: ["transcribe-file", "--file", "/meeting.m4a", "--audio-dir", "/session"] },
    { name: "二つのトラックの録画の再開位置0", options: { kind: "transcribe-file", file: "/meeting.m4a", selfFile: "/self.m4a", from: { 相手: 0, 自分: 0 } }, args: ["transcribe-file", "--file", "/meeting.m4a", "--self-file", "/self.m4a", "--from", "0", "--self-from", "0"] },
    { name: "二つのトラックと音声保存のある録画", options: { kind: "transcribe-file", file: "/meeting.m4a", selfFile: "/self.m4a", from: { 相手: 10.5, 自分: 6 }, audioDir: "/audio dir" }, args: ["transcribe-file", "--file", "/meeting.m4a", "--self-file", "/self.m4a", "--from", "10.5", "--self-from", "6", "--audio-dir", "/audio dir"] },
    { name: "自分のファイルのない録画では自分の再開位置を渡さない", options: { kind: "transcribe-file", file: "/meeting.m4a", from: { 相手: 10, 自分: 6 } }, args: ["transcribe-file", "--file", "/meeting.m4a", "--from", "10"] },
    { name: "相手の再開位置のない録画", options: { kind: "transcribe-file", file: "/meeting.m4a", selfFile: "/self.m4a", from: { 自分: 6 } }, args: ["transcribe-file", "--file", "/meeting.m4a", "--self-file", "/self.m4a", "--self-from", "6"] },
  ] satisfies ReadonlyArray<{ name: string; options: HelperLaunchOptions; args: string[] }>)
  ("$name", ({ options, args }) => Effect.gen(function* () {
    const command = yield* spawnedCommand(options);
    const deadlineIndex = command.args.indexOf("--close-deadline-ms");
    expect(command.args.slice(deadlineIndex, deadlineIndex + 2)).toEqual(["--close-deadline-ms", "3000"]);
    const otherArgs = command.args.filter((_, index) => index !== deadlineIndex && index !== deadlineIndex + 1);
    expect({ command: command.command, args: otherArgs }).toEqual({ command: "server-helper", args: ["fixed-arg", ...args, "--port", "54321"] });
  }));
});

describe("Helpers.launch の close 期限は停止上限から導出する", () => {
  for (const options of [
    { kind: "run", app: "zoom.app", screen: true, selfPause: INITIAL_SELF_PAUSE_STATE },
    { kind: "solo", selfPause: INITIAL_SELF_PAUSE_STATE },
    { kind: "transcribe-file", file: "/meeting.m4a", from: {} },
  ] satisfies HelperLaunchOptions[]) {
    it.effect.each([
      { stopTimeoutMs: 8_765, closeDeadlineMs: "6765" },
      { stopTimeoutMs: 2_001, closeDeadlineMs: "1" },
      { stopTimeoutMs: 2_000, closeDeadlineMs: "0" },
      { stopTimeoutMs: 400, closeDeadlineMs: "0" },
    ])(`${options.kind}: 停止上限 $stopTimeoutMs ms から close 期限 $closeDeadlineMs ms を渡す`, ({ stopTimeoutMs, closeDeadlineMs }) => Effect.gen(function* () {
      const command = yield* spawnedCommand(options).pipe(Effect.provideService(HELPER_STOP_TIMEOUT_MS, stopTimeoutMs));
      const index = command.args.indexOf("--close-deadline-ms");
      expect(command.args.slice(index, index + 2)).toEqual(["--close-deadline-ms", closeDeadlineMs]);
      expect(command.args.filter((arg) => arg === "--close-deadline-ms")).toHaveLength(1);
    }));
  }
});

describe("Helpers.launch の solo は会議アプリ・共有画面の引数を渡さない", () => {
  it.effect("solo の argv に --app も --no-screen も含まない", () => Effect.gen(function* () {
    const command = yield* spawnedCommand({ kind: "solo", audio: { dir: "/audio", attempt: 1 }, selfPause: INITIAL_SELF_PAUSE_STATE });
    expect(command.args[command.args.indexOf("solo") - 1]).toBe("fixed-arg");
    expect(command.args).not.toContain("run");
    expect(command.args).not.toContain("--app");
    expect(command.args).not.toContain("--no-screen");
  }));
});
