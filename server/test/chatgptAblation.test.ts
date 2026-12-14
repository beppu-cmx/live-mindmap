import { resolve } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  createChatgptAblationCommand,
  formatAblationTable,
  parseEdgeJudgeOutput,
  parseEvalOutput,
  parseMapShapeOutput,
  parseMarkdownTables,
  parsePlaySessionDir,
  parseSiblingJudgeOutput,
  planPlayCommand,
  planSessionAnalysisCommands,
  runModelAblation,
  type CommandInvocation,
  type CommandResult,
  type CommandRunner,
  type ModelAblationRow,
} from "../bench/chatgptAblation.ts";
import { runCommand } from "./benchRun.ts";

const EVAL_STDOUT = [
  "| ラン | 会議 | ノード | 深さ | 議題 | 論点 | 案 | 決定 | TODO | 課題 | 要点 | 書き換え/発言 | 1 ノードの書き換えの最多 | 話し中の兄弟の最多 | 入力トークン | キャッシュ書き込みトークン | キャッシュ読み出しトークン | 出力トークン | 決定の再現率 | TODO の再現率 | 決定の種別違い | TODO の種別違い | 補足数 | 補足/時 | 補足が付いた割合 | 補足の同語重複 | 補足の区分 | 補足の出どころ | 補足の遅れ件数 | 補足の遅れ p50 (秒) | 補足の遅れ p90 (秒) | 補足の入力トークン | 補足のキャッシュ書き込みトークン | 補足のキャッシュ読み出しトークン | 補足の出力トークン |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  "| 2026-12-07 | deciding | 42 | 4 | 3 | 5 | 8 | 4 | 6 | 2 | 14 | 12/50 (0.24) | 2 | 5 | 12000 | 3000 | 9000 | 1800 | 4/5 (80%) | 5/6 (83%) | 1 | 0 | 2 | 4.0 | 10% | 0 | 用語: 2 | 内蔵: 2 | 2 | 1.2 | 2.3 | 500 | 0 | 0 | 120 |",
].join("\n");

const EVAL_WITH_SCREEN_STDOUT = [
  "| ラン | 会議 | ノード | 深さ | 議題 | 書き換え/発言 | 1 ノードの書き換えの最多 | 話し中の兄弟の最多 | 入力トークン | キャッシュ書き込みトークン | キャッシュ読み出しトークン | 出力トークン | 決定の再現率 | TODO の再現率 | 決定の種別違い | TODO の種別違い | 指す発言 | うち記憶 | 話だけ | 出てはいけない | 補足数 |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  "| 2026-12-07 | sharing | 30 | 3 | 2 | 5/40 (0.13) | 1 | 4 | 10000 | 2000 | 8000 | 1400 | 3/3 (100%) | 2/2 (100%) | 0 | 0 | 4/5 | 1/2 | 3/3 | 0/4 | 0 |",
].join("\n");

const MAP_SHAPE_STDOUT = [
  "| セッション | 分 | ノード | 議題（入れ子） | 議題/時 | 最大の議題 | 最大のまとまり | 派生の論点 | 子が 1 つ | 鎖の最長 | 同じ種別の鎖の最長 | 最大の深さ | 子の数の分布（0/1/2/3/4/5/6+） |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  "| sessions/run-1 | 30 | 42 | 3（0） | 6.0 | 18 | 18 | 1 | 6（14%） | 2 | 1 | 4 | 25/6/5/4/2/0/0 |",
].join("\n");

const EDGE_JUDGE_STDOUT = [
  "| セッション | 判定した辺 | 具体化 / 答え / 派生 / なし | なし |",
  "| --- | --- | --- | --- |",
  "| run-1 | 38 | 18 / 8 / 10 / 2 | 2（5.3%） |",
].join("\n");

const SIBLING_JUDGE_STDOUT = [
  "| セッション | 子が 5 以上の親 | 判定した子 | 別 / 具体化 / 重なり / 外れ | 別でない | 指定した親 | 最大のまとまり | 5 回の別でない | 中央値 / 閾値 | 合否 |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  "| run-1 | 2 | 12 | 10 / 1 / 1 / 0 | 2（16.7%） | - | n1（18） | - | - | 不要 |",
].join("\n");

const PLAY_STDOUT = [
  "/tmp/sessions/2026-12-07-claude/map.md",
  "/tmp/sessions/2026-12-07-claude/map.json",
  "/tmp/sessions/2026-12-07-claude/map.drawnix",
  "/tmp/sessions/2026-12-07-claude/map.png",
  "/tmp/sessions/2026-12-07-claude/map.html",
].join("\n");

const okResult = (stdout: string, durationMs = 1500): CommandResult => ({
  exitCode: 0,
  stdout,
  stderr: "",
  durationMs,
});

describe("chatgptAblation", () => {
  describe("command planning", () => {
    it("plans play command with LIVE_MINDMAP_PORT=0 and optional --screen", () => {
      expect(
        planPlayCommand({ source: "bench/meetings/deciding.transcript.json", truth: "bench/meetings/deciding.truth.json" }, "gpt-6-luna"),
      ).toEqual({
        stage: "play",
        command: "node",
        args: ["src/cli.ts", "play", "bench/meetings/deciding.transcript.json", "--model", "gpt-6-luna"],
        env: { LIVE_MINDMAP_PORT: "0" },
      });

      expect(
        planPlayCommand(
          {
            source: "bench/meetings/sharing.transcript.json",
            truth: "bench/meetings/sharing.truth.json",
            screen: "bench/meetings/slides.tsv",
          },
          "claude",
        ),
      ).toEqual({
        stage: "play",
        command: "node",
        args: [
          "src/cli.ts",
          "play",
          "bench/meetings/sharing.transcript.json",
          "--model",
          "claude",
          "--screen",
          "bench/meetings/slides.tsv",
        ],
        env: { LIVE_MINDMAP_PORT: "0" },
      });
    });

    it("plans the four session analysis commands in order with optional --screen-truth", () => {
      const withoutScreen = planSessionAnalysisCommands(
        { source: "s.json", truth: "t.json" },
        "/tmp/sessions/run-1",
      );
      expect(withoutScreen).toEqual([
        { stage: "eval", command: "node", args: ["src/cli.ts", "eval", "--truth", "t.json", "/tmp/sessions/run-1"] },
        { stage: "mapShape", command: "node", args: ["bench/mapShape.ts", "/tmp/sessions/run-1"] },
        { stage: "edgeJudge", command: "node", args: ["bench/edgeJudge.ts", "/tmp/sessions/run-1"] },
        { stage: "siblingJudge", command: "node", args: ["bench/siblingJudge.ts", "/tmp/sessions/run-1"] },
      ]);

      const withScreen = planSessionAnalysisCommands(
        { source: "s.json", truth: "t.json", screenTruth: "st.json" },
        "/tmp/sessions/run-1",
      );
      expect(withScreen[0]).toEqual({
        stage: "eval",
        command: "node",
        args: ["src/cli.ts", "eval", "--truth", "t.json", "--screen-truth", "st.json", "/tmp/sessions/run-1"],
      });
    });
  });

  describe("parsers", () => {
    it("extracts session dir from the first non-empty play output line", () => {
      expect(parsePlaySessionDir(`\n  ${PLAY_STDOUT}\n`)).toBe("/tmp/sessions/2026-12-07-claude");
      expect(parsePlaySessionDir("   \n\n")).toBeUndefined();
    });

    it("parses Markdown tables including escaped pipes and backslashes", () => {
      const md = [
        "some preamble",
        "| colA | colB | colC |",
        "| --- | :---: | ---: |",
        "| foo \\| bar | path\\\\dir | 42 |",
        "",
        "| x | y |",
        "| --- | --- |",
        "| 1 | 2 |",
      ].join("\n");
      expect(parseMarkdownTables(md)).toEqual([
        [{ colA: "foo | bar", colB: "path\\dir", colC: "42" }],
        [{ x: "1", y: "2" }],
      ]);
    });

    it("parses eval output with and without screen columns", () => {
      expect(parseEvalOutput(EVAL_STDOUT)).toEqual({
        nodes: "42",
        depth: "4",
        rewritesPerRemark: "12/50 (0.24)",
        inputTokens: "12000",
        cacheWriteTokens: "3000",
        cacheReadTokens: "9000",
        outputTokens: "1800",
        decisionRecall: "4/5 (80%)",
        todoRecall: "5/6 (83%)",
        decisionWrongKind: "1",
        todoWrongKind: "0",
      });

      expect(parseEvalOutput(EVAL_WITH_SCREEN_STDOUT)).toEqual({
        nodes: "30",
        depth: "3",
        rewritesPerRemark: "5/40 (0.13)",
        inputTokens: "10000",
        cacheWriteTokens: "2000",
        cacheReadTokens: "8000",
        outputTokens: "1400",
        decisionRecall: "3/3 (100%)",
        todoRecall: "2/2 (100%)",
        decisionWrongKind: "0",
        todoWrongKind: "0",
        pointing: "4/5",
        memory: "1/2",
        talkOnly: "3/3",
        leaked: "0/4",
      });

      expect(parseEvalOutput("not a table")).toBeUndefined();
    });

    it("parses mapShape, edgeJudge, and siblingJudge outputs", () => {
      expect(parseMapShapeOutput(MAP_SHAPE_STDOUT)).toEqual({
        nodes: "42",
        topics: "3（0）",
        topicsPerHour: "6.0",
        maxGroup: "18",
        oneChild: "6（14%）",
        longestChain: "2",
        maxDepth: "4",
      });

      expect(parseEdgeJudgeOutput(EDGE_JUDGE_STDOUT)).toEqual({
        judgedEdges: "38",
        breakdown: "18 / 8 / 10 / 2",
        none: "2（5.3%）",
      });

      expect(parseSiblingJudgeOutput(SIBLING_JUDGE_STDOUT)).toEqual({
        judgedChildren: "12",
        breakdown: "10 / 1 / 1 / 0",
        notSeparate: "2（16.7%）",
        verdict: "不要",
      });

      expect(parseMapShapeOutput("| a |\n| --- |\n| 1 |")).toBeUndefined();
      expect(parseEdgeJudgeOutput("| a |\n| --- |\n| 1 |")).toBeUndefined();
      expect(parseSiblingJudgeOutput("| a |\n| --- |\n| 1 |")).toBeUndefined();
    });
  });

  describe("runModelAblation and CLI command", () => {
    it.effect("runs all five stages sequentially and collects metrics", () => Effect.gen(function* () {
      const seen: CommandInvocation[] = [];
      const runner: CommandRunner = (inv) => {
        seen.push(inv);
        switch (inv.stage) {
          case "play":
            return Effect.succeed(okResult(PLAY_STDOUT, 12340));
          case "eval":
            return Effect.succeed(okResult(EVAL_STDOUT));
          case "mapShape":
            return Effect.succeed(okResult(MAP_SHAPE_STDOUT));
          case "edgeJudge":
            return Effect.succeed(okResult(EDGE_JUDGE_STDOUT));
          case "siblingJudge":
            return Effect.succeed(okResult(SIBLING_JUDGE_STDOUT));
        }
      };

      const row = yield* runModelAblation(
        { source: "bench/meetings/deciding.transcript.json", truth: "bench/meetings/deciding.truth.json" },
        "claude",
        runner,
      );

      expect(seen.map((inv) => inv.stage)).toEqual(["play", "eval", "mapShape", "edgeJudge", "siblingJudge"]);
      expect(row).toEqual({
        ok: true,
        model: "claude",
        playSeconds: 12.34,
        eval: parseEvalOutput(EVAL_STDOUT)!,
        mapShape: parseMapShapeOutput(MAP_SHAPE_STDOUT)!,
        edgeJudge: parseEdgeJudgeOutput(EDGE_JUDGE_STDOUT)!,
        siblingJudge: parseSiblingJudgeOutput(SIBLING_JUDGE_STDOUT)!,
      });
    }));

    it.effect("returns a failed row and stops remaining stages for that model when a stage fails", () => Effect.gen(function* () {
      const seen: string[] = [];
      const runner: CommandRunner = (inv) => {
        seen.push(inv.stage);
        if (inv.stage === "play") return Effect.succeed(okResult(PLAY_STDOUT));
        if (inv.stage === "eval") return Effect.succeed(okResult(EVAL_STDOUT));
        return Effect.succeed({ exitCode: 2, stdout: "", stderr: "mapShape failed\ndetails", durationMs: 50 });
      };

      const row = yield* runModelAblation(
        { source: "s.json", truth: "t.json" },
        "gpt-6-luna",
        runner,
      );

      expect(seen).toEqual(["play", "eval", "mapShape"]);
      expect(row).toEqual({
        ok: false,
        model: "gpt-6-luna",
        failedStage: "mapShape",
        reason: "exit code 2: mapShape failed",
      });
    }));

    it.effect("prints planned commands in --dry-run without invoking the runner", () => Effect.gen(function* () {
      let calls = 0;
      const runner: CommandRunner = () => {
        calls++;
        return Effect.succeed(okResult(""));
      };

      const { result, stdout } = yield* runCommand(createChatgptAblationCommand(runner), [
        "--dry-run",
        "--truth",
        "bench/meetings/deciding.truth.json",
        "--model",
        "claude",
        "--model",
        "gpt-6-luna",
        "bench/meetings/deciding.transcript.json",
      ]);

      expect(result._tag).toBe("Success");
      expect(calls).toBe(0);
      expect(stdout).toContain("LIVE_MINDMAP_PORT=0 node src/cli.ts play bench/meetings/deciding.transcript.json --model claude");
      expect(stdout).toContain("LIVE_MINDMAP_PORT=0 node src/cli.ts play bench/meetings/deciding.transcript.json --model gpt-6-luna");
      expect(stdout).toContain(`node src/cli.ts eval --truth ${resolve("bench/meetings/deciding.truth.json")} <sessionDir>`);
      expect(stdout).toContain("node bench/siblingJudge.ts <sessionDir>");
    }));

    it.effect("continues running subsequent models after an earlier model fails", () => Effect.gen(function* () {
      const runner: CommandRunner<{ readonly message: string }> = (inv) => {
        if (inv.stage === "play" && inv.args.includes("broken-model")) {
          return Effect.fail({ message: "spawn ENOENT" });
        }
        switch (inv.stage) {
          case "play":
            return Effect.succeed(okResult(PLAY_STDOUT, 4200));
          case "eval":
            return Effect.succeed(okResult(EVAL_STDOUT));
          case "mapShape":
            return Effect.succeed(okResult(MAP_SHAPE_STDOUT));
          case "edgeJudge":
            return Effect.succeed(okResult(EDGE_JUDGE_STDOUT));
          case "siblingJudge":
            return Effect.succeed(okResult(SIBLING_JUDGE_STDOUT));
        }
      };

      const { result, stdout } = yield* runCommand(createChatgptAblationCommand(runner), [
        "--truth",
        "bench/meetings/deciding.truth.json",
        "--model",
        "broken-model",
        "--model",
        "claude",
        "bench/meetings/deciding.transcript.json",
      ]);

      expect(result._tag).toBe("Success");
      const [table] = parseMarkdownTables(stdout);
      expect(table).toHaveLength(2);
      expect(table![0]).toMatchObject({
        モデル: "broken-model",
        状態: "failed:play",
        備考: "spawn ENOENT",
      });
      expect(table![1]).toMatchObject({
        モデル: "claude",
        状態: "ok",
        "play (秒)": "4.2",
        ノード: "42",
        決定の再現率: "4/5 (80%)",
        辺なし: "2（5.3%）",
        兄弟別でない: "2（16.7%）",
        兄弟合否: "不要",
      });
    }));
  });

  describe("formatAblationTable", () => {
    it("includes screen columns only when present and escapes pipes in failure reasons", () => {
      const rows: ModelAblationRow[] = [
        {
          ok: true,
          model: "claude",
          playSeconds: 8.5,
          eval: parseEvalOutput(EVAL_WITH_SCREEN_STDOUT)!,
          mapShape: parseMapShapeOutput(MAP_SHAPE_STDOUT)!,
          edgeJudge: parseEdgeJudgeOutput(EDGE_JUDGE_STDOUT)!,
          siblingJudge: parseSiblingJudgeOutput(SIBLING_JUDGE_STDOUT)!,
        },
        {
          ok: false,
          model: "gpt-6-luna",
          failedStage: "edgeJudge",
          reason: "bad | cell",
        },
      ];

      const md = formatAblationTable(rows);
      expect(md).toContain("bad \\| cell");
      const [parsed] = parseMarkdownTables(md);
      expect(parsed).toHaveLength(2);
      expect(parsed![0]).toMatchObject({
        モデル: "claude",
        指す発言: "4/5",
        うち記憶: "1/2",
        話だけ: "3/3",
        出てはいけない: "0/4",
      });
      expect(parsed![1]).toMatchObject({
        モデル: "gpt-6-luna",
        状態: "failed:edgeJudge",
        指す発言: "-",
        備考: "bad | cell",
      });
    });
  });
});
