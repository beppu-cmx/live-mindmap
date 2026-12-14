import { dirname } from "node:path";
import { NodeRuntime } from "@effect/platform-node";
import { Clock, Effect, Option, Result, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import type { ChildProcessSpawner } from "effect/process";
import { escapeCell } from "../src/core/markdownTable.ts";
import { exitNaturally } from "../src/exitNaturally.ts";
import { benchProgram, write } from "./entry.ts";
import { spawnText } from "./spawnText.ts";

export type AblationStage = "play" | "eval" | "mapShape" | "edgeJudge" | "siblingJudge";

export type AblationOptions = {
  readonly source: string;
  readonly truth: string;
  readonly screen?: string;
  readonly screenTruth?: string;
};

export type CommandInvocation = {
  readonly stage: AblationStage;
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
};

export type CommandResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
};

export type CommandRunner<E = never, R = never> = (
  invocation: CommandInvocation,
) => Effect.Effect<CommandResult, E, R>;

export type EvalMetrics = {
  readonly nodes: string;
  readonly depth: string;
  readonly rewritesPerRemark: string;
  readonly inputTokens: string;
  readonly cacheWriteTokens: string;
  readonly cacheReadTokens: string;
  readonly outputTokens: string;
  readonly decisionRecall: string;
  readonly todoRecall: string;
  readonly decisionWrongKind: string;
  readonly todoWrongKind: string;
  readonly pointing?: string;
  readonly memory?: string;
  readonly talkOnly?: string;
  readonly leaked?: string;
};

export type MapShapeMetrics = {
  readonly nodes: string;
  readonly topics: string;
  readonly topicsPerHour: string;
  readonly maxGroup: string;
  readonly oneChild: string;
  readonly longestChain: string;
  readonly maxDepth: string;
};

export type EdgeJudgeMetrics = {
  readonly judgedEdges: string;
  readonly breakdown: string;
  readonly none: string;
};

export type SiblingJudgeMetrics = {
  readonly judgedChildren: string;
  readonly breakdown: string;
  readonly notSeparate: string;
  readonly verdict: string;
};

export type ModelAblationRow =
  | {
      readonly ok: true;
      readonly model: string;
      readonly playSeconds: number;
      readonly eval: EvalMetrics;
      readonly mapShape: MapShapeMetrics;
      readonly edgeJudge: EdgeJudgeMetrics;
      readonly siblingJudge: SiblingJudgeMetrics;
    }
  | {
      readonly ok: false;
      readonly model: string;
      readonly failedStage: AblationStage;
      readonly reason: string;
    };

export class CommandSpawnFailed extends Schema.TaggedError<CommandSpawnFailed>()("CommandSpawnFailed", {
  stage: Schema.Literals(["play", "eval", "mapShape", "edgeJudge", "siblingJudge"]),
  message: Schema.String,
}) {}

export function planPlayCommand(options: AblationOptions, model: string): CommandInvocation {
  return {
    stage: "play",
    command: "node",
    args: [
      "src/cli.ts",
      "play",
      options.source,
      "--model",
      model,
      ...(options.screen !== undefined ? ["--screen", options.screen] : []),
    ],
    env: { LIVE_MINDMAP_PORT: "0" },
  };
}

export function planSessionAnalysisCommands(options: AblationOptions, sessionDir: string): readonly CommandInvocation[] {
  return [
    {
      stage: "eval",
      command: "node",
      args: [
        "src/cli.ts",
        "eval",
        "--truth",
        options.truth,
        ...(options.screenTruth !== undefined ? ["--screen-truth", options.screenTruth] : []),
        sessionDir,
      ],
    },
    {
      stage: "mapShape",
      command: "node",
      args: ["bench/mapShape.ts", sessionDir],
    },
    {
      stage: "edgeJudge",
      command: "node",
      args: ["bench/edgeJudge.ts", sessionDir],
    },
    {
      stage: "siblingJudge",
      command: "node",
      args: ["bench/siblingJudge.ts", sessionDir],
    },
  ];
}

export function parsePlaySessionDir(stdout: string): string | undefined {
  const firstLine = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) return undefined;
  return dirname(firstLine);
}

function readEscapedChar(text: string, index: number): string | undefined {
  if (text[index] !== "\\") return undefined;
  const next = text[index + 1];
  return next === "|" || next === "\\" ? next : undefined;
}

function splitMarkdownRow(line: string): string[] | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|") || trimmed.length < 2) return undefined;
  const cells: string[] = [];
  let current = "";
  let closed = false;
  for (let i = 1; i < trimmed.length; i++) {
    const escaped = readEscapedChar(trimmed, i);
    if (escaped !== undefined) {
      current += escaped;
      i++;
      continue;
    }
    if (trimmed[i] === "|") {
      cells.push(current.trim());
      current = "";
      closed = i === trimmed.length - 1;
      continue;
    }
    current += trimmed[i]!;
  }
  return closed && cells.length > 0 ? cells : undefined;
}

const isSeparatorRow = (cells: readonly string[]): boolean =>
  cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));

export function parseMarkdownTables(markdown: string): Array<Array<Record<string, string>>> {
  const lines = markdown.split(/\r?\n/);
  const tables: Array<Array<Record<string, string>>> = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    const headers = splitMarkdownRow(lines[i]!);
    const separator = splitMarkdownRow(lines[i + 1]!);
    if (headers === undefined || separator === undefined || !isSeparatorRow(separator)) continue;
    const rows: Array<Record<string, string>> = [];
    let j = i + 2;
    for (; j < lines.length; j++) {
      const cells = splitMarkdownRow(lines[j]!);
      if (cells === undefined) break;
      const record: Record<string, string> = {};
      for (let col = 0; col < headers.length; col++) {
        record[headers[col]!] = cells[col] ?? "";
      }
      rows.push(record);
    }
    tables.push(rows);
    i = j - 1;
  }
  return tables;
}

function findTableRow(markdown: string, requiredHeaders: readonly string[]): Record<string, string> | undefined {
  for (const table of parseMarkdownTables(markdown)) {
    const row = table[0];
    if (row !== undefined && requiredHeaders.every((header) => header in row)) {
      return row;
    }
  }
  return undefined;
}

const EVAL_REQUIRED_HEADERS = [
  "ノード",
  "深さ",
  "書き換え/発言",
  "入力トークン",
  "キャッシュ書き込みトークン",
  "キャッシュ読み出しトークン",
  "出力トークン",
  "決定の再現率",
  "TODO の再現率",
  "決定の種別違い",
  "TODO の種別違い",
] as const;

export function parseEvalOutput(stdout: string): EvalMetrics | undefined {
  const row = findTableRow(stdout, EVAL_REQUIRED_HEADERS);
  if (row === undefined) return undefined;
  return {
    nodes: row["ノード"]!,
    depth: row["深さ"]!,
    rewritesPerRemark: row["書き換え/発言"]!,
    inputTokens: row["入力トークン"]!,
    cacheWriteTokens: row["キャッシュ書き込みトークン"]!,
    cacheReadTokens: row["キャッシュ読み出しトークン"]!,
    outputTokens: row["出力トークン"]!,
    decisionRecall: row["決定の再現率"]!,
    todoRecall: row["TODO の再現率"]!,
    decisionWrongKind: row["決定の種別違い"]!,
    todoWrongKind: row["TODO の種別違い"]!,
    ...(row["指す発言"] !== undefined ? { pointing: row["指す発言"] } : {}),
    ...(row["うち記憶"] !== undefined ? { memory: row["うち記憶"] } : {}),
    ...(row["話だけ"] !== undefined ? { talkOnly: row["話だけ"] } : {}),
    ...(row["出てはいけない"] !== undefined ? { leaked: row["出てはいけない"] } : {}),
  };
}

const MAP_SHAPE_REQUIRED_HEADERS = [
  "ノード",
  "議題（入れ子）",
  "議題/時",
  "最大のまとまり",
  "子が 1 つ",
  "鎖の最長",
  "最大の深さ",
] as const;

export function parseMapShapeOutput(stdout: string): MapShapeMetrics | undefined {
  const row = findTableRow(stdout, MAP_SHAPE_REQUIRED_HEADERS);
  if (row === undefined) return undefined;
  return {
    nodes: row["ノード"]!,
    topics: row["議題（入れ子）"]!,
    topicsPerHour: row["議題/時"]!,
    maxGroup: row["最大のまとまり"]!,
    oneChild: row["子が 1 つ"]!,
    longestChain: row["鎖の最長"]!,
    maxDepth: row["最大の深さ"]!,
  };
}

const EDGE_JUDGE_REQUIRED_HEADERS = ["判定した辺", "具体化 / 答え / 派生 / なし", "なし"] as const;

export function parseEdgeJudgeOutput(stdout: string): EdgeJudgeMetrics | undefined {
  const row = findTableRow(stdout, EDGE_JUDGE_REQUIRED_HEADERS);
  if (row === undefined) return undefined;
  return {
    judgedEdges: row["判定した辺"]!,
    breakdown: row["具体化 / 答え / 派生 / なし"]!,
    none: row["なし"]!,
  };
}

const SIBLING_JUDGE_REQUIRED_HEADERS = ["判定した子", "別 / 具体化 / 重なり / 外れ", "別でない", "合否"] as const;

export function parseSiblingJudgeOutput(stdout: string): SiblingJudgeMetrics | undefined {
  const row = findTableRow(stdout, SIBLING_JUDGE_REQUIRED_HEADERS);
  if (row === undefined) return undefined;
  return {
    judgedChildren: row["判定した子"]!,
    breakdown: row["別 / 具体化 / 重なり / 外れ"]!,
    notSeparate: row["別でない"]!,
    verdict: row["合否"]!,
  };
}

function failureReason(result: CommandResult): string {
  const firstStderr = result.stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return firstStderr === undefined
    ? `exit code ${result.exitCode}`
    : `exit code ${result.exitCode}: ${firstStderr}`;
}

function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return String(error);
}

const runStage = Effect.fnUntraced(function* <E, R>(
  invocation: CommandInvocation,
  runner: CommandRunner<E, R>,
) {
  const outcome = yield* Effect.result(runner(invocation));
  if (Result.isFailure(outcome)) {
    return { ok: false as const, failedStage: invocation.stage, reason: errorMessage(outcome.failure) };
  }
  if (outcome.success.exitCode !== 0) {
    return { ok: false as const, failedStage: invocation.stage, reason: failureReason(outcome.success) };
  }
  return { ok: true as const, result: outcome.success };
});

export const runModelAblation = Effect.fnUntraced(function* <E, R>(
  options: AblationOptions,
  model: string,
  runner: CommandRunner<E, R>,
): Effect.fn.Return<ModelAblationRow, never, R> {
  const playStep = yield* runStage(planPlayCommand(options, model), runner);
  if (!playStep.ok) {
    return { ok: false, model, failedStage: playStep.failedStage, reason: playStep.reason };
  }
  const sessionDir = parsePlaySessionDir(playStep.result.stdout);
  if (sessionDir === undefined) {
    return { ok: false, model, failedStage: "play", reason: "play の出力からセッションフォルダを取得できません" };
  }

  const [evalInv, mapShapeInv, edgeJudgeInv, siblingJudgeInv] = planSessionAnalysisCommands(options, sessionDir);

  const evalStep = yield* runStage(evalInv!, runner);
  if (!evalStep.ok) return { ok: false, model, failedStage: evalStep.failedStage, reason: evalStep.reason };
  const evalMetrics = parseEvalOutput(evalStep.result.stdout);
  if (evalMetrics === undefined) return { ok: false, model, failedStage: "eval", reason: "eval の表を解析できません" };

  const mapShapeStep = yield* runStage(mapShapeInv!, runner);
  if (!mapShapeStep.ok) return { ok: false, model, failedStage: mapShapeStep.failedStage, reason: mapShapeStep.reason };
  const mapShapeMetrics = parseMapShapeOutput(mapShapeStep.result.stdout);
  if (mapShapeMetrics === undefined) return { ok: false, model, failedStage: "mapShape", reason: "mapShape の表を解析できません" };

  const edgeJudgeStep = yield* runStage(edgeJudgeInv!, runner);
  if (!edgeJudgeStep.ok) return { ok: false, model, failedStage: edgeJudgeStep.failedStage, reason: edgeJudgeStep.reason };
  const edgeJudgeMetrics = parseEdgeJudgeOutput(edgeJudgeStep.result.stdout);
  if (edgeJudgeMetrics === undefined) return { ok: false, model, failedStage: "edgeJudge", reason: "edgeJudge の表を解析できません" };

  const siblingJudgeStep = yield* runStage(siblingJudgeInv!, runner);
  if (!siblingJudgeStep.ok) return { ok: false, model, failedStage: siblingJudgeStep.failedStage, reason: siblingJudgeStep.reason };
  const siblingJudgeMetrics = parseSiblingJudgeOutput(siblingJudgeStep.result.stdout);
  if (siblingJudgeMetrics === undefined) return { ok: false, model, failedStage: "siblingJudge", reason: "siblingJudge の表を解析できません" };

  return {
    ok: true,
    model,
    playSeconds: playStep.result.durationMs / 1000,
    eval: evalMetrics,
    mapShape: mapShapeMetrics,
    edgeJudge: edgeJudgeMetrics,
    siblingJudge: siblingJudgeMetrics,
  };
});

export function formatAblationTable(rows: readonly ModelAblationRow[]): string {
  const hasScreen = rows.some((row) => row.ok && row.eval.pointing !== undefined);
  const headers = [
    "モデル",
    "状態",
    "play (秒)",
    "ノード",
    "最大の深さ",
    "議題（入れ子）",
    "最大のまとまり",
    "子が 1 つ",
    "鎖の最長",
    "書き換え/発言",
    "決定の再現率",
    "TODO の再現率",
    "決定の種別違い",
    "TODO の種別違い",
    ...(hasScreen ? ["指す発言", "うち記憶", "話だけ", "出てはいけない"] : []),
    "辺なし",
    "兄弟別でない",
    "兄弟合否",
    "入力/出力トークン",
    "備考",
  ];
  const line = (cells: readonly string[]) => `| ${cells.map(escapeCell).join(" | ")} |`;
  const formattedRows = rows.map((row) => {
    if (!row.ok) {
      return line([
        row.model,
        `failed:${row.failedStage}`,
        "-",
        "-",
        "-",
        "-",
        "-",
        "-",
        "-",
        "-",
        "-",
        "-",
        "-",
        "-",
        ...(hasScreen ? ["-", "-", "-", "-"] : []),
        "-",
        "-",
        "-",
        "-",
        row.reason,
      ]);
    }
    return line([
      row.model,
      "ok",
      row.playSeconds.toFixed(1),
      row.eval.nodes,
      row.mapShape.maxDepth,
      row.mapShape.topics,
      row.mapShape.maxGroup,
      row.mapShape.oneChild,
      row.mapShape.longestChain,
      row.eval.rewritesPerRemark,
      row.eval.decisionRecall,
      row.eval.todoRecall,
      row.eval.decisionWrongKind,
      row.eval.todoWrongKind,
      ...(hasScreen
        ? [row.eval.pointing ?? "-", row.eval.memory ?? "-", row.eval.talkOnly ?? "-", row.eval.leaked ?? "-"]
        : []),
      row.edgeJudge.none,
      row.siblingJudge.notSeparate,
      row.siblingJudge.verdict,
      `${row.eval.inputTokens}/${row.eval.outputTokens}`,
      "-",
    ]);
  });
  return [line(headers), line(headers.map(() => "---")), ...formattedRows].join("\n") + "\n";
}

function formatInvocation(invocation: CommandInvocation): string {
  const envPrefix = invocation.env === undefined
    ? ""
    : `${Object.entries(invocation.env).map(([key, value]) => `${key}=${value}`).join(" ")} `;
  return `${envPrefix}${invocation.command} ${invocation.args.join(" ")}`;
}

export const childProcessRunner: CommandRunner<CommandSpawnFailed, ChildProcessSpawner.ChildProcessSpawner> = Effect.fnUntraced(
  function* (invocation: CommandInvocation) {
    const startedAt = yield* Clock.currentTimeMillis;
    const command = invocation.command === "node" ? process.execPath : invocation.command;
    const { exitCode, stdout, stderr } = yield* spawnText(command, invocation.args, { env: invocation.env, extendEnv: true }).pipe(
      Effect.catchTag("PlatformError", (error) =>
        Effect.fail(new CommandSpawnFailed({ stage: invocation.stage, message: error.message })),
      ),
    );
    const finishedAt = yield* Clock.currentTimeMillis;
    return { exitCode, stdout, stderr, durationMs: Math.max(0, finishedAt - startedAt) };
  },
);

export function createChatgptAblationCommand<E, R>(runner: CommandRunner<E, R>) {
  return Command.make(
    "chatgptAblation",
    {
      source: Argument.String("source").pipe(
        Argument.withDescription("play に渡す文字起こし JSON または過去のセッションフォルダ"),
      ),
      truth: Flag.File("truth").pipe(
        Flag.withDescription("eval に渡す正解ファイル（JSON）"),
      ),
      screen: Flag.File("screen").pipe(
        Flag.withDescription("play に渡す共有画面の一覧 slides.tsv"),
        Flag.optional,
      ),
      screenTruth: Flag.File("screen-truth").pipe(
        Flag.withDescription("eval に渡す共有画面の正解ファイル（JSON）"),
        Flag.optional,
      ),
      models: Flag.String("model").pipe(
        Flag.withDescription("比較するモデル名（1 つ以上、複数指定可）"),
        Flag.atLeast(1),
      ),
      dryRun: Flag.Boolean("dry-run").pipe(
        Flag.withDescription("コマンドを実行せず、各モデルの実行予定だけを出力する"),
        Flag.withDefault(false),
      ),
    },
    Effect.fn("chatgptAblation")(function* ({ source, truth, screen, screenTruth, models, dryRun }) {
      const options: AblationOptions = {
        source,
        truth,
        ...(Option.isSome(screen) ? { screen: screen.value } : {}),
        ...(Option.isSome(screenTruth) ? { screenTruth: screenTruth.value } : {}),
      };
      if (dryRun) {
        const lines: string[] = [];
        for (const model of models) {
          lines.push(`# model: ${model}`);
          lines.push(formatInvocation(planPlayCommand(options, model)));
          for (const invocation of planSessionAnalysisCommands(options, "<sessionDir>")) {
            lines.push(formatInvocation(invocation));
          }
        }
        yield* write(lines.join("\n"));
        return;
      }
      const rows: ModelAblationRow[] = [];
      for (const model of models) {
        rows.push(yield* runModelAblation(options, model, runner));
      }
      yield* write(formatAblationTable(rows));
    }),
  ).pipe(
    Command.withDescription("複数のモデルで play・eval・mapShape・edgeJudge・siblingJudge を順に実行し、数値指標だけを Markdown 表で比較する"),
  );
}

if (import.meta.main) {
  benchProgram(createChatgptAblationCommand(childProcessRunner)).pipe(
    NodeRuntime.runMain({ disableErrorReporting: true, teardown: exitNaturally }),
  );
}
