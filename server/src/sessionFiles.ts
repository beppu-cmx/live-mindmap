import { basename, join } from "node:path";
import { Cause, Console, DateTime, Deferred, Effect, FileSystem, Layer, PlatformError, Predicate, Ref, Result, Schema, Semaphore } from "effect";
import { MapCapture } from "./capture.ts";
import { ReviewPageFailed, writeReviewPages, type ReviewVariant } from "./review.ts";
import {
  DiffUpdater,
  exportFiles,
  LogEvent,
  logTimestamp,
  makeSession,
  makeTranscriptSession,
  SessionLog,
  SessionWriteFailed,
  StartEvent,
  TitleEvent,
  toJsonExport,
  type IntakeLogEvent,
  type SelfPauseLogEvent,
  type InvalidLogEvent,
  type Session,
  type Snapshot,
} from "./core/index.ts";
import { errorMessage, fileReason, formatIssues, oneLine } from "./truthFile.ts";
import { supportsImages, type ExecutableModel } from "./modelSelection.ts";
import type { NotIntakeFrame, SendFrame } from "./viewers.ts";

export const EXPORT_FILE = "export.json";
export const LOG_FILE = "log.jsonl";
export const SCREENS_DIR = "screens";

export class NoSavedSession extends Schema.TaggedError<NoSavedSession>()("NoSavedSession", { sessionsDir: Schema.String }) {}
export class MissingSessionLog extends Schema.TaggedError<MissingSessionLog>()("MissingSessionLog", { path: Schema.String }) {}
export class MissingStartLine extends Schema.TaggedError<MissingStartLine>()("MissingStartLine", { path: Schema.String }) {}
export class BrokenLogLine extends Schema.TaggedError<BrokenLogLine>()("BrokenLogLine", {
  path: Schema.String,
  line: Schema.Finite,
  kind: Schema.Literals(["json", "event"]),
  reason: Schema.String,
}) {}

const isNotDirectory = (error: PlatformError.PlatformError): boolean =>
  Predicate.hasProperty(error.cause, "code") && error.cause.code === "ENOTDIR";

const pathExists = (fs: FileSystem.FileSystem, path: string) =>
  fs.exists(path).pipe(Effect.catchIf(isNotDirectory, () => Effect.succeed(false)));

export const latestSessionDir = Effect.fn("latestSessionDir")(function* (sessionsDir: string, file: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* pathExists(fs, sessionsDir))) return yield* new NoSavedSession({ sessionsDir });
  const names = yield* fs.readDirectory(sessionsDir).pipe(
    Effect.catchIf((error) => error.reason._tag === "NotFound" || isNotDirectory(error), () => Effect.fail(new NoSavedSession({ sessionsDir }))),
  );
  const latest = (yield* Effect.filter(names, (name) => pathExists(fs, join(sessionsDir, name, file)))).sort().at(-1);
  return latest === undefined ? yield* new NoSavedSession({ sessionsDir }) : join(sessionsDir, latest);
});

const decodeLine = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeEvent = Schema.decodeUnknownEffect(LogEvent);
const schemaReason = (error: Schema.SchemaError): string =>
  oneLine(formatIssues(error.issue).issues.map(({ message }) => message).join(" / "));

export const readLogLines = Effect.fn("readLogLines")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(path);
  const lines = text.split("\n")
    .map((line, i) => ({ text: line, no: i + 1 }))
    .filter((line) => line.text.trim() !== "");
  const events: unknown[] = [];
  for (const line of lines) {
    events.push(yield* decodeLine(line.text).pipe(
      Effect.mapError((error) => new BrokenLogLine({ path, line: line.no, kind: "json", reason: schemaReason(error) })),
    ));
  }
  return { lines, events };
});

export type SessionLogRead = {
  readonly dir: string;
  readonly path: string;
  readonly events: ReadonlyArray<unknown>;
  readonly select: (schemas: ReadonlyArray<(typeof LogEvent.members)[number]>) => Effect.Effect<LogEvent[], BrokenLogLine>;
  readonly lineOf: (event: LogEvent) => number;
  readonly brokenAt: (error: InvalidLogEvent) => BrokenLogLine;
};

const isStart = Schema.is(Schema.Struct({ type: StartEvent.fields.type }));

export const readSessionLog = Effect.fn("readSessionLog")(function* (dir: string): Effect.fn.Return<SessionLogRead, MissingSessionLog | BrokenLogLine | PlatformError.PlatformError, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const path = join(dir, LOG_FILE);
  if (!(yield* pathExists(fs, path))) return yield* new MissingSessionLog({ path });
  const { lines, events } = yield* readLogLines(path).pipe(
    Effect.catchIf(
      (error) => PlatformError.isPlatformError(error) && error.reason._tag === "NotFound",
      () => Effect.fail(new MissingSessionLog({ path })),
    ),
  );
  const eventFailure = (index: number, reason: string) => new BrokenLogLine({
    path,
    line: lines.length === 0 ? 1 : lines[index]!.no,
    kind: "event",
    reason,
  });
  const selectedLines = new Map<LogEvent, number>();
  const select = Effect.fnUntraced(function* (schemas: ReadonlyArray<(typeof LogEvent.members)[number]>) {
    const selected = Schema.is(Schema.Struct({ type: Schema.Literals(schemas.map((schema) => schema.fields.type.literal)) }));
    const decoded: LogEvent[] = [];
    for (const [index, event] of events.entries()) {
      if (!selected(event)) continue;
      const value = yield* decodeEvent(event).pipe(
        Effect.mapError((error) => eventFailure(index, schemaReason(error))),
      );
      selectedLines.set(value, lines[index]!.no);
      decoded.push(value);
    }
    return decoded;
  });
  return { dir, path, events, select, lineOf: (event) => selectedLines.get(event)!, brokenAt: (error) => eventFailure(error.index, error.reason) };
});

export const startOf = Effect.fn("startOf")(function* (log: SessionLogRead) {
  const events = yield* log.select([StartEvent, TitleEvent]);
  const start = events.find((event) => event.type === "start");
  if (start === undefined) return yield* new MissingStartLine({ path: log.path });
  const title = events.findLast((event) => event.type === "title")?.title ?? start.title;
  return { ...start, title };
});

export const isLocal = (log: SessionLogRead): boolean => {
  const start = log.events.find(isStart);
  if (start === undefined) return false;
  const decoded = Schema.decodeUnknownResult(StartEvent)(start);
  return Result.isSuccess(decoded) && decoded.success.model?.local === true;
};

export const writeExportFiles = Effect.fnUntraced(function* (dir: string, snapshot: Snapshot, names: ReadonlyMap<string, string>) {
  const fs = yield* FileSystem.FileSystem;
  const paths: string[] = [];
  for (const [name, content] of Object.entries(exportFiles(toJsonExport(snapshot, snapshot.remarks, names)))) {
    const path = join(dir, name);
    yield* fs.writeFileString(path, content.endsWith("\n") ? content : content + "\n");
    paths.push(path);
  }
  return paths;
});

export const captureWarning = (reason: string) => `map.png を書き出せませんでした: ${reason}`;
export const reviewWarning = (file: string, reason: string) => `${file} を書き出せませんでした: ${reason}`;

const RECORDING_PATTERN = /^(相手|自分).*\.m4a$/;
const SELF_RECORDING_PATTERN = /^自分.*\.m4a$/;

// FileSystem に lstat が無く stat はリンクを辿るため、readLink が成功するか（= リンクか）で見分ける
const hasRecording = Effect.fnUntraced(function* (dir: string, pattern: RegExp) {
  const fs = yield* FileSystem.FileSystem;
  for (const name of yield* fs.readDirectory(dir)) {
    if (!pattern.test(name)) continue;
    const path = join(dir, name);
    if (yield* fs.readLink(path).pipe(Effect.as(true), Effect.orElseSucceed(() => false))) continue;
    if ((yield* fs.stat(path)).type === "File") return true;
  }
  return false;
});

export const selfReviewVariants = Effect.fnUntraced(function* (dir: string) {
  const variants: readonly ReviewVariant[] = (yield* hasRecording(dir, SELF_RECORDING_PATTERN))
    ? [{ file: "map-audio-自分.html", audio: true, track: "自分" }]
    : [];
  return variants;
});

export const reviewVariants = Effect.fnUntraced(function* (dir: string) {
  const variants: readonly ReviewVariant[] = (yield* hasRecording(dir, RECORDING_PATTERN))
    ? [{ file: "map.html", audio: false }, { file: "map-audio.html", audio: true }]
    : [{ file: "map.html", audio: false }];
  return variants;
});

export class ExportFilesFailed extends Schema.TaggedError<ExportFilesFailed>()("ExportFilesFailed", { message: Schema.String }) {}

export const writeReviews = Effect.fnUntraced(function* (dir: string) {
  const variants = yield* reviewVariants(dir).pipe(Effect.mapError((e) => new ReviewPageFailed({ message: errorMessage(e) })));
  const { events } = yield* readSessionLog(dir);
  return yield* writeReviewPages(dir, events, variants);
});

export const writeExportsAndCapture = Effect.fnUntraced(function* (dir: string, snapshot: Snapshot, formatReason: (e: unknown) => string, names: ReadonlyMap<string, string>) {
  const paths = yield* writeExportFiles(dir, snapshot, names).pipe(Effect.mapError((e) => new ExportFilesFailed({ message: `マップを書き出せませんでした: ${dir}（${fileReason(e)}）` })));
  const warnings: string[] = [];
  const warn = Effect.fnUntraced(function* (message: string) {
    warnings.push(message);
    yield* Console.error(message);
  });
  const orWarn = <A, E, R>(effect: Effect.Effect<A, E, R>, warning: (reason: string) => string) =>
    Effect.catchCauseIf(
      effect,
      (cause) => Cause.hasFails(cause) && !Cause.hasDies(cause) && !Cause.hasInterrupts(cause),
      (cause) => Effect.as(warn(warning(formatReason(Cause.squash(cause)))), undefined),
    );
  const png = join(dir, "map.png");
  const captured = yield* orWarn(
    Effect.as(Effect.flatMap(MapCapture, (service) => service.capture(snapshot, png)), true),
    captureWarning,
  );
  if (captured) paths.push(png);
  const reviewed = yield* orWarn(writeReviews(dir), (reason) => reviewWarning("map.html", reason));
  if (reviewed) {
    paths.push(...reviewed.paths);
    for (const { file, reason } of reviewed.skipped) yield* warn(reviewWarning(file, reason));
  }
  return { paths, warnings };
});

export const createSessionDir = Effect.fnUntraced(function* (sessionsDir: string, at?: DateTime.DateTime) {
  const fs = yield* FileSystem.FileSystem;
  const base = join(sessionsDir, DateTime.formatIso(at ?? DateTime.nowUnsafe()).replaceAll(":", "-"));
  yield* fs.makeDirectory(sessionsDir, { recursive: true });
  for (let n = 1; ; n++) {
    const dir = n === 1 ? base : `${base}-${n}`;
    const created = yield* fs.makeDirectory(dir).pipe(
      Effect.as(true),
      Effect.catchIf((e) => e.reason._tag === "AlreadyExists", () => Effect.succeed(false)),
    );
    if (created) return dir;
  }
});

export type LoggedSessionOptions = {
  model: ExecutableModel;
  dir: string;
  title?: string;
  criteria?: readonly string[];
  logShiftMs?: number;
  carriedTerms?: readonly string[];
  send?: SendFrame<NotIntakeFrame>;
  onDiff?: Effect.Effect<void>;
};

const openLogged = Effect.fnUntraced(function* ({ dir, title, criteria, logShiftMs = 0, carriedTerms, send, onDiff, model }: Omit<LoggedSessionOptions, "model"> & { model: ExecutableModel | undefined }, updater: DiffUpdater["Service"] | undefined) {
  const fs = yield* FileSystem.FileSystem;
  const failed = yield* Deferred.make<SessionWriteFailed>();
  const writeFailure = Deferred.await(failed);
  const writeError = Effect.gen(function* () {
    return (yield* Deferred.isDone(failed)) ? yield* writeFailure : undefined;
  });
  const write = Effect.fnUntraced(function* (path: string, data: string, options?: Parameters<FileSystem.FileSystem["writeFileString"]>[2]) {
    const previous = yield* writeError;
    if (previous !== undefined) return yield* previous;
    return yield* fs.writeFileString(path, data, options).pipe(Effect.catch((cause) => Effect.gen(function* () {
      yield* Deferred.succeed(failed, new SessionWriteFailed({ path, cause }));
      const failure = yield* writeFailure;
      return yield* failure;
    })));
  });
  const writeLogLine = (event: LogEvent | IntakeLogEvent | SelfPauseLogEvent) =>
    Effect.suspend(() => write(join(dir, LOG_FILE), JSON.stringify({ at: logTimestamp(logShiftMs), ...event }) + "\n", { flag: "a" }));
  const writeExport = (session: Session) =>
    Effect.flatMap(session.exportJson, (json) => write(join(dir, EXPORT_FILE), JSON.stringify(json)));
  const lock = yield* Semaphore.make(1);
  const serialized = <A, E, R>(effect: Effect.Effect<A, E, R>) => lock.withPermit(Effect.uninterruptible(effect));
  const appendLog = (event: LogEvent | IntakeLogEvent | SelfPauseLogEvent) => serialized(writeLogLine(event));
  const current = yield* Ref.make<Session | undefined>(undefined);
  const log = Layer.succeed(SessionLog)(
    SessionLog.of({
      write: (event) =>
        serialized(Effect.gen(function* () {
          yield* writeLogLine(event.type === "start" && model !== undefined ? { ...event, model: { name: model.name, route: model.route, local: model.local } } : event);
          const session = yield* Ref.get(current);
          if (!session) return;
          yield* writeExport(session);
          if (send && (event.type === "diff" || event.type === "diff-update-paused" || event.type === "diff-update-state")) {
            yield* send({ type: "diff-update", state: yield* session.diffUpdate });
          }
          if (send && event.type === "speaker-name") {
            const json = yield* session.exportJson;
            yield* send({ type: "speaker-names", names: Object.entries(json.speakerNames ?? {}).map(([label, name]) => ({ label, name })) });
          }
          if (send && event.type === "discussion-notice") yield* send({ type: "discussion-notice", text: event.text });
          if (send && event.type === "title") yield* Effect.flatMap(session.snapshot, (snapshot) => send({ type: "snapshot", snapshot }));
        })),
      reflected: (success) => Effect.gen(function* () {
        const session = yield* Ref.get(current);
        if (session === undefined) return;
        if (success && send) yield* Effect.flatMap(session.snapshot, (snapshot) => send({ type: "snapshot", snapshot }));
        if (onDiff) yield* onDiff;
      }),
      writeScreen: (file, bytes) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(join(dir, SCREENS_DIR), { recursive: true });
          yield* fs.writeFile(join(dir, SCREENS_DIR, file), bytes);
        }).pipe(Effect.orDie),
      readScreen: (file) => fs.readFile(join(dir, SCREENS_DIR, file)).pipe(Effect.orDie),
    }),
  );
  const images = supportsImages(model);
  const options = { title: title ?? basename(dir), criteria, images, logShiftMs, carriedTerms };
  const session = yield* (updater === undefined ? makeTranscriptSession(options) : makeSession(options).pipe(Effect.provideService(DiffUpdater, updater))).pipe(Effect.provide(log));
  yield* serialized(Effect.gen(function* () {
    yield* Ref.set(current, session);
    if (send) {
      yield* send({ type: "speaker-names", names: [] });
      yield* send({ type: "diff-update", state: yield* session.diffUpdate });
    }
    yield* writeExport(session);
  }));
  if (send) yield* Effect.flatMap(session.snapshot, (snapshot) => send({ type: "snapshot", snapshot }));
  return { session, appendLog, writeFailure, writeError };
});

export const openLoggedSession = Effect.fnUntraced(function* (options: LoggedSessionOptions) {
  return yield* openLogged(options, yield* DiffUpdater);
});

export const openLoggedTranscriptSession = (options: Omit<LoggedSessionOptions, "model">) => openLogged({ ...options, model: undefined }, undefined);
