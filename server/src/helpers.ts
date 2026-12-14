import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { Context, Deferred, Effect, Fiber, Layer, Predicate, Schedule, Schema, Stream, type Scope } from "effect";
import type { PlatformError } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { HELPER_RUN_STDERR_TAIL_LINES, INITIAL_SELF_PAUSE_STATE, STDERR_TAIL_LINES, tailLines, type SelfPauseSeq, type SelfPauseState, type Track } from "./core/index.ts";
import { openHelperSocket } from "./helperSocket.ts";

export const HELPER_STOP_TIMEOUT_MS = Context.Reference("live-mindmap/HelperStopTimeoutMs", { defaultValue: (): number => 5_000 });
const HELPER_CLOSE_MARGIN_MS = 2_000;

type PortProbe = {
  once: (event: "error", listener: (error: Error) => void) => unknown;
  listen: (port: number, host: string, onListening: () => void) => unknown;
  address: () => { readonly port: number } | string | null;
  close: (callback?: () => void) => unknown;
};

export const CreatePortProbe = Context.Reference("live-mindmap/CreatePortProbe", { defaultValue: (): (() => PortProbe) => () => createServer() });

export type HelperExitInfo = { code: number | null; signal: string | null };

export class HelperLaunchFailure extends Schema.TaggedError<HelperLaunchFailure>()("HelperLaunchFailure", {
  stderrTail: Schema.Array(Schema.String),
  exit: Schema.optional(Schema.Struct({ code: Schema.NullOr(Schema.Finite), signal: Schema.NullOr(Schema.String) })),
}) {
  override get message(): string {
    return `ヘルパーを起動できません: ${this.stderrTail.join("\n")}`;
  }
}

export const HELPER_CONTROL_TOKEN_ENV = "LIVE_MINDMAP_HELPER_CONTROL_TOKEN";

export type HelperAttempt = {
  events: Stream.Stream<string>;
  stop: Effect.Effect<void>;
  exit: Effect.Effect<HelperExitInfo>;
  stderrTail: Effect.Effect<ReadonlyArray<string>>;
  send: (message: HelperMessage) => Effect.Effect<void>;
};

export type HelperInstruction = { readonly type: "self-pause" | "reading-pause"; readonly paused: boolean };

export type HelperMessage =
  | { readonly type: "self-pause"; readonly paused: boolean; readonly seq: SelfPauseSeq }
  | { readonly type: "reading-pause"; readonly paused: boolean };

export type HelperCommand = { command: string; args: string[] };

type LiveRecordingOptions = {
  readonly origin?: string;
  readonly selfPause: SelfPauseState;
  readonly audio?: { readonly dir: string; readonly attempt: number };
};

export type HelperLaunchOptions =
  | ({
    readonly kind: "run";
    readonly app: string;
    readonly screen: boolean;
  } & LiveRecordingOptions)
  | ({
    readonly kind: "solo";
  } & LiveRecordingOptions)
  | {
    readonly kind: "transcribe-file";
    readonly file: string;
    readonly selfFile?: string;
    readonly from: Partial<Readonly<Record<Track, number>>>;
    readonly audioDir?: string;
  };

const audioArgs = (audio: LiveRecordingOptions["audio"]): string[] =>
  audio === undefined ? [] : ["--audio-dir", audio.dir, "--audio-index", String(audio.attempt)];

const originAndSelfPauseArgs = ({ origin, selfPause }: LiveRecordingOptions): string[] => [
  ...(origin === undefined ? [] : ["--origin", origin]),
  ...(selfPause.manual === INITIAL_SELF_PAUSE_STATE.manual ? [] : ["--self-manual", selfPause.manual]),
  ...(selfPause.basis === INITIAL_SELF_PAUSE_STATE.basis ? [] : ["--self-basis", selfPause.basis]),
  ...(selfPause.lastKnown === INITIAL_SELF_PAUSE_STATE.lastKnown ? [] : ["--self-last-known", selfPause.lastKnown]),
  ...(selfPause.idleFor === INITIAL_SELF_PAUSE_STATE.idleFor ? [] : ["--self-idle-for", String(selfPause.idleFor)]),
];

const runArgs = (options: Extract<HelperLaunchOptions, { kind: "run" }>): string[] => [
  "run", "--app", options.app,
  ...audioArgs(options.audio),
  ...(options.screen ? [] : ["--no-screen"]),
  ...originAndSelfPauseArgs(options),
];

// solo は会議アプリも共有画面も持たないので、--app と --no-screen を渡さない
const soloArgs = (options: Extract<HelperLaunchOptions, { kind: "solo" }>): string[] => [
  "solo",
  ...audioArgs(options.audio),
  ...originAndSelfPauseArgs(options),
];

const launchArgs = (options: HelperLaunchOptions): string[] => {
  switch (options.kind) {
    case "run": return runArgs(options);
    case "solo": return soloArgs(options);
    case "transcribe-file": return transcribeArgs(options);
  }
};

const transcribeArgs = ({ file, selfFile, from, audioDir }: Extract<HelperLaunchOptions, { kind: "transcribe-file" }>): string[] => [
  "transcribe-file", "--file", file,
  ...(selfFile === undefined ? [] : ["--self-file", selfFile]),
  ...(from.相手 === undefined ? [] : ["--from", String(from.相手)]),
  ...(selfFile === undefined || from.自分 === undefined ? [] : ["--self-from", String(from.自分)]),
  ...(audioDir === undefined ? [] : ["--audio-dir", audioDir]),
];

const readText = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) => Stream.mkString(Stream.decodeText(stream));

export const runHelperCommand = Effect.fnUntraced(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  helper: HelperCommand,
  args: ReadonlyArray<string>,
  options: { readonly stdout?: "ignore"; readonly forceKillAfter?: number } = {},
) {
  const handle = yield* spawner.spawn(ChildProcess.make(helper.command, [...helper.args, ...args], { stdin: "ignore", ...options }));
  const [stdout, stderr, code] = yield* Effect.all(
    [options.stdout === "ignore" ? Effect.succeed("") : readText(handle.stdout), readText(handle.stderr), handle.exitCode],
    { concurrency: "unbounded" },
  );
  return { stdout, stderr, code };
});

export const stderrReason = (stderr: string, code: number): string =>
  tailLines(stderr, STDERR_TAIL_LINES).join("\n").trim() || `終了コード ${code}`;

const checkFields = {
  microphone: Schema.Literals(["notDetermined", "denied", "authorized"]),
  speechJa: Schema.Struct({
    status: Schema.Literals(["unsupported", "supported", "downloading", "installed"]),
    installedLocales: Schema.Array(Schema.String),
  }),
};
const HelperCheckSchema = Schema.Struct({ ...checkFields, screenCapture: Schema.Boolean });
const HelperCheckNoScreenSchema = Schema.Struct(checkFields);
export type HelperCheck = typeof HelperCheckNoScreenSchema.Type & { readonly screenCapture?: boolean };

export class HelperCheckFailure extends Schema.TaggedError<HelperCheckFailure>()("HelperCheckFailure", {
  message: Schema.String,
}) {}

export class HelperCreationDateFailure extends Schema.TaggedError<HelperCreationDateFailure>()("HelperCreationDateFailure", {
  message: Schema.String,
}) {}

const HelperCreationDateSchema = Schema.Struct({ creationDate: Schema.NullOr(Schema.String) });

export class HelperInstallFailure extends Schema.TaggedError<HelperInstallFailure>()("HelperInstallFailure", {
  message: Schema.String,
}) {}

export class Helpers extends Context.Service<Helpers, {
  check: (options: { readonly screen: boolean }) => Effect.Effect<HelperCheck, HelperCheckFailure>;
  installSpeechJa: Stream.Stream<string, HelperInstallFailure>;
  creationDate: (file: string) => Effect.Effect<string | null, HelperCreationDateFailure>;
  apps: Effect.Effect<unknown>;
  launch: (options: HelperLaunchOptions, stopRequested: Deferred.Deferred<void>) => Effect.Effect<HelperAttempt, HelperLaunchFailure, Scope.Scope>;
}>()("live-mindmap/server/Helpers") {
  static readonly layer = (helper: HelperCommand): Layer.Layer<Helpers, never, ChildProcessSpawner.ChildProcessSpawner> =>
    Layer.effect(Helpers)(make(helper));
}

// exitCode はシグナルで終わると、文面に `receipt of signal: '<SIGNAL>'` を埋めた PlatformError で失敗する。
// 文面は PlatformError の message ではなく、元の Error（cause）側にある
const SIGNAL_PATTERN = /receipt of signal: '([^']+)'/;
const exitInfoOfFailure = (error: PlatformError.PlatformError): HelperExitInfo => {
  const text = Predicate.isError(error.cause) ? error.cause.message : "";
  return { code: null, signal: SIGNAL_PATTERN.exec(text)?.[1] ?? null };
};

class HelperListFailure extends Schema.TaggedError<HelperListFailure>()("HelperListFailure", {
  message: Schema.String,
}) {}

const decodeJsonText = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const freePort = (createProbe: () => PortProbe) => Effect.callback<number, HelperLaunchFailure>((resume) => {
  const fail = (reason: string) => resume(Effect.fail(new HelperLaunchFailure({ stderrTail: [reason] })));
  const probe = createProbe();
  let closed = false;
  probe.once("error", (error) => fail(error.message));
  probe.listen(0, "127.0.0.1", () => {
    if (closed) return probe.close();
    const address = probe.address();
    if (!address || typeof address === "string") return fail("空きポートを取得できません");
    probe.close(() => resume(Effect.succeed(address.port)));
  });
  return Effect.sync(() => {
    closed = true;
    probe.close();
  });
});

const connectRetry = Schedule.min([Schedule.exponential("10 millis"), Schedule.spaced("200 millis")]);

const make = Effect.fnUntraced(function* (helper: HelperCommand) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const stopTimeoutMs = yield* HELPER_STOP_TIMEOUT_MS;
  const createProbe = yield* CreatePortProbe;

  const listFailed = (reason: string) => Effect.die(new HelperListFailure({ message: reason }));
  const apps = Effect.scoped(
    Effect.gen(function* () {
      const { stdout, stderr, code } = yield* runHelperCommand(spawner, helper, ["list"]);
      if (code !== 0) return yield* listFailed(`ヘルパーの list が失敗しました: ${stderr.trim() || `終了コード ${code}`}`);
      return yield* decodeJsonText(stdout).pipe(
        Effect.catchTag("SchemaError", () => listFailed(`ヘルパーの list の出力が JSON ではありません: ${stdout.trim()}`)),
      );
    }),
  ).pipe(Effect.catchTag("PlatformError", (error) => listFailed(`ヘルパーの list が失敗しました: ${error.message}`)));

  const check = Effect.fnUntraced(function* (options: { readonly screen: boolean }) {
    const { stdout, stderr, code } = yield* runHelperCommand(spawner, helper, ["check", ...(options.screen ? [] : ["--no-screen"])], { forceKillAfter: stopTimeoutMs });
    if (code !== 0) return yield* new HelperCheckFailure({ message: `ヘルパーの check が失敗しました: ${stderr.trim() || `終了コード ${code}`}` });
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(options.screen ? HelperCheckSchema : HelperCheckNoScreenSchema))(stdout);
  }, Effect.scoped, Effect.mapError((error) => new HelperCheckFailure({ message: error.message })));

  const creationDate = Effect.fnUntraced(function* (file: string) {
    const { stdout, stderr, code } = yield* runHelperCommand(spawner, helper, ["creation-date", "--file", file], { forceKillAfter: stopTimeoutMs });
    if (code !== 0) return yield* new HelperCreationDateFailure({ message: `ヘルパーの creation-date が失敗しました: ${stderr.trim() || `終了コード ${code}`}` });
    const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(HelperCreationDateSchema))(stdout);
    return decoded.creationDate;
  }, Effect.scoped, Effect.mapError((error) => new HelperCreationDateFailure({ message: error.message })));

  const installSpeechJa = Stream.unwrap(Effect.gen(function* () {
    const handle = yield* spawner.spawn(ChildProcess.make(helper.command, [...helper.args, "install-speech-ja"], {
      stdin: "ignore", stdout: "ignore", forceKillAfter: stopTimeoutMs,
    }));
    const scope = yield* Effect.scope;
    const exited = yield* Effect.forkIn(handle.exitCode, scope);
    let stderrTail: ReadonlyArray<string> = [];
    const progress = handle.stderr.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.tap((line) => Effect.sync(() => { stderrTail = [...stderrTail, line].slice(-STDERR_TAIL_LINES); })),
    );
    const completed = Effect.gen(function* () {
      const code = yield* Fiber.join(exited);
      if (code !== 0) return yield* new HelperInstallFailure({ message: `日本語モデルの導入が失敗しました: ${stderrTail.join("\n") || `終了コード ${code}`}` });
    });
    return Stream.concat(progress, Stream.drain(Stream.fromEffect(completed)));
  })).pipe(Stream.mapError((error) => new HelperInstallFailure({ message: error.message })));

  const launch = Effect.fnUntraced(function* (
    options: HelperLaunchOptions,
    stopRequested: Deferred.Deferred<void>,
  ): Effect.fn.Return<HelperAttempt, HelperLaunchFailure, Scope.Scope> {
    const scope = yield* Effect.scope;
    const port = yield* freePort(createProbe);
    const controlToken = randomBytes(32).toString("hex");
    // 既定の detached: true のまま起動し、プロセスグループごと止める。forceKillAfter は Scope の後始末（kill を通らない）にも効かせる
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(helper.command, [...helper.args, ...launchArgs(options), "--port", String(port), "--close-deadline-ms", String(Math.max(0, stopTimeoutMs - HELPER_CLOSE_MARGIN_MS))], {
          stdin: "ignore",
          stdout: "ignore",
          env: { [HELPER_CONTROL_TOKEN_ENV]: controlToken },
          extendEnv: true,
          forceKillAfter: stopTimeoutMs,
        }),
      )
      .pipe(Effect.mapError((error) => new HelperLaunchFailure({ stderrTail: [error.message], exit: { code: null, signal: null } })));

    const stderrChunks: Uint8Array[] = [];
    const stderrFiber = yield* Effect.forkIn(
      handle.stderr.pipe(
        Stream.runForEach((chunk) =>
          Effect.sync(() => {
            process.stderr.write(chunk);
            stderrChunks.push(chunk);
          }),
        ),
        Effect.ignore({ log: "Debug", message: "ヘルパーの標準エラーを読み切れない" }),
      ),
      scope,
    );
    const stderrTail = Effect.sync(() => tailLines(Buffer.concat(stderrChunks).toString(), HELPER_RUN_STDERR_TAIL_LINES));

    // exitCode は "exit" で解決するので、標準エラーのストリームを読み終えてから終わり方を確定する
    const exited = yield* Deferred.make<HelperExitInfo>();
    yield* Effect.forkIn(
      Effect.gen(function* () {
        const info = yield* handle.exitCode.pipe(
          Effect.map((code): HelperExitInfo => ({ code, signal: null })),
          Effect.catch((error) => Effect.succeed(exitInfoOfFailure(error))),
        );
        yield* Fiber.join(stderrFiber);
        yield* Deferred.succeed(exited, info);
      }),
      scope,
    );

    const stop = handle.kill({ forceKillAfter: stopTimeoutMs }).pipe(Effect.ignore({ log: "Debug", message: "ヘルパーを止められない" }));
    yield* Effect.forkIn(Effect.andThen(Deferred.await(stopRequested), stop), scope);

    const connect = openHelperSocket(`ws://127.0.0.1:${port}`, controlToken).pipe(
      Effect.retry(connectRetry),
      Effect.catchTag("HelperSocketError", (error) => Effect.die(error)),
    );
    const helperEnded = Effect.gen(function* () {
      const exit = yield* Deferred.await(exited);
      return yield* new HelperLaunchFailure({ stderrTail: yield* stderrTail, exit });
    });
    const socket = yield* Effect.raceFirst(connect, helperEnded);
    const send = (message: HelperMessage) => socket.send(JSON.stringify({ ...message, token: controlToken }));

    return { events: socket.events, stop, exit: Deferred.await(exited), stderrTail, send };
  });

  return Helpers.of({ apps, launch, check, installSpeechJa, creationDate });
});
