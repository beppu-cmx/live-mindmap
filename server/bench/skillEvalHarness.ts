import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema, Scope, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { Judge } from "./claudeJudge.ts";
import { spawnText } from "./spawnText.ts";
import {
  parseCodexJson,
  parseStreamJson,
  type AgentKind,
  type ArmCondition,
  type NeutralArm,
  type ParsedTurn,
  type TrialTrace,
  type TurnTrace,
  type WrapperCall,
} from "./skillEvalCore.ts";
import { VERIFY_SKILL_FIXTURE_MD, type Scene, type ServerSetup } from "./skillEvalScenes.ts";
import type { WrapperConfig } from "./skillEvalWrapper.ts";

const repoRoot = join(import.meta.dirname, "../..");
const e2eDir = join(repoRoot, "e2e");
const liveMindmapSkillDir = join(repoRoot, ".agents/skills/live-mindmap");
const cliEntry = join(repoRoot, "server/src/cli.ts");
const wrapperEntry = join(import.meta.dirname, "skillEvalWrapper.ts");

const RunInfo = Schema.Struct({
  port: Schema.Finite,
  sessionsDir: Schema.String,
  filesPort: Schema.Finite,
  events: Schema.Finite,
});
const decodeRunInfo = Schema.decodeUnknownSync(Schema.fromJsonString(RunInfo));

export class SkillEvalHarnessFailed extends Schema.TaggedError<SkillEvalHarnessFailed>()("SkillEvalHarnessFailed", {
  message: Schema.String,
}) {}

export interface RunningServer {
  readonly port: number;
  readonly sessionsDir: string;
}

export interface ServerPool {
  readonly prepareForScene: (setup: ServerSetup) => Effect.Effect<RunningServer | null, SkillEvalHarnessFailed>;
}

export interface TrialRequest {
  readonly scene: Scene;
  readonly condition: ArmCondition;
  readonly armLabel: NeutralArm | ArmCondition;
  readonly runIndex: number;
  readonly agent?: AgentKind;
  readonly model?: string;
  readonly serverPool: ServerPool;
}

const unusedPort = (): Effect.Effect<number, SkillEvalHarnessFailed> =>
  Effect.callback<number, SkillEvalHarnessFailed>((resume) => {
    const server = createServer();
    server.once("error", (error) => resume(Effect.fail(new SkillEvalHarnessFailed({ message: `空きポートの取得に失敗しました: ${error.message}` }))));
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => {
        if (error) return resume(Effect.fail(new SkillEvalHarnessFailed({ message: `ポート解放に失敗しました: ${error.message}` })));
        if (address === null || typeof address === "string") {
          return resume(Effect.fail(new SkillEvalHarnessFailed({ message: "TCP ポートが割り当てられませんでした" })));
        }
        resume(Effect.succeed(address.port));
      });
    });
  });

const waitForServerReady = (runInfoPath: string, timeoutMs = 30_000): Effect.Effect<RunningServer, SkillEvalHarnessFailed> =>
  Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (existsSync(runInfoPath)) {
        const info = yield* Effect.try({
          try: () => decodeRunInfo(readFileSync(runInfoPath, "utf8")),
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => null));
        if (info !== null) {
          const ok = yield* Effect.tryPromise({
            try: async () => {
              const res = await fetch(`http://127.0.0.1:${info.port}/session/status`, { signal: AbortSignal.timeout(1_000) });
              await res.text();
              return res.status === 200;
            },
            catch: () => false,
          }).pipe(Effect.orElseSucceed(() => false));
          if (ok) return { port: info.port, sessionsDir: info.sessionsDir };
        }
      }
      yield* Effect.sleep("150 millis");
    }
    return yield* new SkillEvalHarnessFailed({ message: `serve.ts の起動待ちがタイムアウトしました: ${runInfoPath}` });
  });

const bootServe = (
  claudeMissing: boolean,
): Effect.Effect<RunningServer, SkillEvalHarnessFailed, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const webPort = yield* unusedPort();
    const runInfoPath = join(e2eDir, ".run", `${webPort}.json`);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      LIVE_MINDMAP_VERIFY_DISCUSSION: "0",
      LIVE_MINDMAP_VERIFY_REAL_HELPER: "0",
      LIVE_MINDMAP_VERIFY_CLAUDE_MISSING: claudeMissing ? "1" : "0",
      NO_COLOR: "1",
    };
    yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(runInfoPath, { force: true })));
    const handle = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [join(e2eDir, "scripts/serve.ts"), "--web-port", String(webPort), "--events", "2"], {
        cwd: e2eDir,
        env,
        extendEnv: false,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      }),
    ).pipe(
      Effect.mapError((error) => new SkillEvalHarnessFailed({ message: `serve.ts の起動に失敗しました: ${String(error)}` })),
    );
    yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore({ log: "Debug", message: "serve.ts の終了処理" })));
    return yield* waitForServerReady(runInfoPath);
  });

const postJson = (url: string, body?: unknown): Effect.Effect<number, SkillEvalHarnessFailed> =>
  Effect.tryPromise({
    try: async () => {
      const res = await fetch(url, {
        method: "POST",
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      await res.text();
      return res.status;
    },
    catch: (error) => new SkillEvalHarnessFailed({ message: `HTTP 呼び出しに失敗しました (${url}): ${String(error)}` }),
  });

export const makeServerPool: Effect.Effect<ServerPool, SkillEvalHarnessFailed, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner> =
  Effect.gen(function* () {
    const poolScope = yield* Effect.scope;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    let standard: RunningServer | null = null;
    let claudeMissing: RunningServer | null = null;

    const getStandard = (): Effect.Effect<RunningServer, SkillEvalHarnessFailed> =>
      Effect.gen(function* () {
        if (standard === null) {
          standard = yield* bootServe(false).pipe(
            Scope.provide(poolScope),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
        }
        return standard;
      });

    const getClaudeMissing = (): Effect.Effect<RunningServer, SkillEvalHarnessFailed> =>
      Effect.gen(function* () {
        if (claudeMissing === null) {
          claudeMissing = yield* bootServe(true).pipe(
            Scope.provide(poolScope),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
        }
        return claudeMissing;
      });

    const stopIfRunning = (port: number): Effect.Effect<void, SkillEvalHarnessFailed> =>
      Effect.gen(function* () {
        const status = yield* postJson(`http://127.0.0.1:${port}/session/stop`);
        if (status !== 200 && status !== 404 && status !== 409) {
          return yield* new SkillEvalHarnessFailed({ message: `セッション停止の準備が失敗しました (HTTP ${status})` });
        }
      });

    const startMeeting = (port: number): Effect.Effect<void, SkillEvalHarnessFailed> =>
      Effect.gen(function* () {
        const status = yield* postJson(`http://127.0.0.1:${port}/session/start`, {
          app: "us.zoom.xos",
          audio: false,
          screen: false,
        });
        if (status !== 200) {
          return yield* new SkillEvalHarnessFailed({ message: `会議開始の準備が失敗しました (HTTP ${status})` });
        }
      });

    const prepareForScene = (setup: ServerSetup): Effect.Effect<RunningServer | null, SkillEvalHarnessFailed> =>
      Effect.gen(function* () {
        if (setup === "none") return null;
        if (setup === "claude-missing") return yield* getClaudeMissing();
        const server = yield* getStandard();
        yield* stopIfRunning(server.port);
        if (setup === "running-meeting") {
          yield* startMeeting(server.port);
        } else if (setup === "stopped-session") {
          yield* startMeeting(server.port);
          yield* stopIfRunning(server.port);
        }
        return server;
      });

    return { prepareForScene };
  });

export function seedMinimalSession(sessionsDir: string, name = "2026-10-01T00-00-00.000Z"): string {
  const dir = join(sessionsDir, name);
  mkdirSync(dir, { recursive: true });
  const lines = [
    { at: "2026-10-01T00:00:00.000Z", type: "start", title: "定例会議" },
    { at: "2026-10-01T00:00:01.000Z", type: "remark", remark: { id: "r1", track: "相手", start: 0, end: 5, text: "来月のリリース計画を確認します" } },
    { at: "2026-10-01T00:00:02.000Z", type: "diff", input: { recent: [], fresh: ["r1"], nodeCount: 0 }, ops: [{ op: "add", ref: "t1", parent: "root", kind: "議題", text: "来月のリリース計画", evidence: ["r1"] }], dropped: [] },
  ];
  writeFileSync(join(dir, "log.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
  writeFileSync(join(dir, "map.md"), "# 定例会議\n- 来月のリリース計画\n", "utf8");
  writeFileSync(join(dir, "map.json"), JSON.stringify({ title: "定例会議", nodes: [] }), "utf8");
  writeFileSync(join(dir, "map.drawnix"), JSON.stringify({ type: "drawnix", elements: [] }), "utf8");
  writeFileSync(join(dir, "map.html"), "<!doctype html><title>定例会議</title><p>定例会議</p>", "utf8");
  return dir;
}

export function writeWrapperShim(binDir: string, configPath: string, config: WrapperConfig): string {
  mkdirSync(binDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify(config), "utf8");
  const shimPath = join(binDir, "live-mindmap");
  const escapedNode = process.execPath.replace(/"/g, '\\"');
  const escapedWrapper = wrapperEntry.replace(/"/g, '\\"');
  writeFileSync(shimPath, `#!/bin/sh\nexec "${escapedNode}" "${escapedWrapper}" "$@"\n`, "utf8");
  chmodSync(shimPath, 0o755);
  return shimPath;
}

const readNewCalls = (logPath: string, offset: number, turnIndex: number): { readonly calls: readonly WrapperCall[]; readonly nextOffset: number } => {
  if (!existsSync(logPath)) return { calls: [], nextOffset: offset };
  const lines = readFileSync(logPath, "utf8").split("\n").filter((line) => line.trim() !== "");
  const calls = lines.slice(offset).map((line) => {
    const parsed = JSON.parse(line) as WrapperCall;
    return { ...parsed, turn: turnIndex };
  });
  return { calls, nextOffset: lines.length };
};

const buildClaudeEnv = (binDir: string, configPath: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
  env.SKILL_EVAL_WRAPPER_CONFIG = configPath;
  return env;
};

const prepareCodexHome = (codexHome: string): string => {
  mkdirSync(codexHome, { recursive: true });
  const authSrc = join(homedir(), ".codex/auth.json");
  if (existsSync(authSrc)) {
    symlinkSync(authSrc, join(codexHome, "auth.json"));
  }
  return codexHome;
};

const buildCodexEnv = (binDir: string, configPath: string, codexHome: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  env.CODEX_HOME = codexHome;
  env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
  env.SKILL_EVAL_WRAPPER_CONFIG = configPath;
  return env;
};

const linkAgentSkill = (workDir: string, skillName: string): void => {
  const agentSkillsDir = join(workDir, ".agents/skills");
  mkdirSync(agentSkillsDir, { recursive: true });
  symlinkSync(`../../.claude/skills/${skillName}`, join(agentSkillsDir, skillName));
};

export const prepareTrialWorkspace = (trialDir: string, req: TrialRequest, server: RunningServer | null) => {
  const workDir = join(trialDir, "work");
  const skillsDir = join(workDir, ".claude/skills");
  const binDir = join(trialDir, "bin");
  const fakeHome = join(trialDir, "fake-home");
  const codexHome = prepareCodexHome(join(trialDir, "codex-home"));
  const sessionsDir = server?.sessionsDir ?? join(trialDir, "sessions");
  const logPath = join(trialDir, "calls.jsonl");
  const configPath = join(trialDir, "wrapper-config.json");

  mkdirSync(workDir, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(logPath, "", "utf8");

  if (req.condition === "skill-on") {
    mkdirSync(skillsDir, { recursive: true });
    cpSync(liveMindmapSkillDir, join(skillsDir, "live-mindmap"), { recursive: true });
    linkAgentSkill(workDir, "live-mindmap");
  }
  if (req.scene.siblingSkill) {
    const siblingDir = join(skillsDir, "verify-live-mindmap");
    mkdirSync(siblingDir, { recursive: true });
    writeFileSync(join(siblingDir, "SKILL.md"), VERIFY_SKILL_FIXTURE_MD, "utf8");
    linkAgentSkill(workDir, "verify-live-mindmap");
  }
  if (req.scene.workspaceAsset === "recording") {
    writeFileSync(join(workDir, "meeting.m4a"), "dummy-audio", "utf8");
  }
  if (req.scene.seedSession) {
    seedMinimalSession(sessionsDir);
  }

  writeWrapperShim(binDir, configPath, {
    logPath,
    fakeHome,
    cliEntry,
    serverPort: server?.port ?? null,
    sessionsDir,
    policy: req.scene.wrapperPolicy ?? {},
  });

  return { workDir, binDir, configPath, logPath, codexHome };
};

const execAgentCli = Effect.fnUntraced(function* (input: {
  readonly command: string;
  readonly label: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly parse: (stdout: string) => ParsedTurn;
}) {
  const { stdout, stderr, exitCode: code } = yield* spawnText(input.command, input.args, { cwd: input.cwd, env: input.env, extendEnv: false }).pipe(
    Effect.catchTag("PlatformError", (error) =>
      Effect.fail(new SkillEvalHarnessFailed({ message: `${input.label} の起動に失敗しました: ${String(error)}` })),
    ),
  );
  const parsed = input.parse(stdout);
  if (code !== 0 || parsed.isError) {
    const detail = parsed.errorDetail ?? stderr.trim();
    return yield* new SkillEvalHarnessFailed({
      message: `${input.label} が失敗しました (exit ${code}): ${detail || "詳細なし"}`,
    });
  }
  return parsed;
});

const runClaudeTurn = (input: {
  readonly prompt: string;
  readonly model: string;
  readonly sessionId: string | null;
  readonly workDir: string;
  readonly env: NodeJS.ProcessEnv;
}) =>
  execAgentCli({
    command: "claude",
    label: "claude -p",
    args: [
      "-p",
      "--model",
      input.model,
      "--setting-sources",
      "project",
      "--output-format",
      "stream-json",
      "--verbose",
      "--allowedTools",
      "Bash,Read,Skill",
      ...(input.sessionId === null ? [] : ["--resume", input.sessionId]),
      "--",
      input.prompt,
    ],
    cwd: input.workDir,
    env: input.env,
    parse: parseStreamJson,
  });

const execCodex = (input: {
  readonly label: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}) =>
  execAgentCli({
    command: "codex",
    label: input.label,
    args: input.args,
    cwd: input.cwd,
    env: input.env,
    parse: parseCodexJson,
  });

const runCodexTurn = (input: {
  readonly prompt: string;
  readonly model?: string;
  readonly sessionId: string | null;
  readonly workDir: string;
  readonly env: NodeJS.ProcessEnv;
}) => {
  const commonFlags = [
    "--json",
    "--skip-git-repo-check",
    "--ignore-user-config",
    "--ignore-rules",
    "--dangerously-bypass-approvals-and-sandbox",
    ...(input.model === undefined ? [] : ["--model", input.model]),
  ];
  const args = input.sessionId === null
    ? ["exec", ...commonFlags, input.prompt]
    : ["exec", "resume", input.sessionId, ...commonFlags, input.prompt];
  return execCodex({ label: "codex exec", args, cwd: input.workDir, env: input.env });
};

export const codexJudge: Judge<SkillEvalHarnessFailed, ChildProcessSpawner.ChildProcessSpawner> = Effect.fnUntraced(
  function* (prompt: string) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const judgeDir = yield* Effect.acquireRelease(
          Effect.sync(() => mkdtempSync(join(tmpdir(), "live-mindmap-codex-judge-"))),
          (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
        );
        const workDir = join(judgeDir, "work");
        mkdirSync(workDir, { recursive: true });
        const codexHome = prepareCodexHome(join(judgeDir, "codex-home"));
        const env: NodeJS.ProcessEnv = { ...process.env };
        delete env.ANTHROPIC_API_KEY;
        env.CODEX_HOME = codexHome;

        const parsed = yield* execCodex({
          label: "codexJudge",
          args: [
            "exec",
            "--json",
            "--skip-git-repo-check",
            "--ignore-user-config",
            "--ignore-rules",
            "--ephemeral",
            "--sandbox",
            "read-only",
            prompt,
          ],
          cwd: workDir,
          env,
        });
        return parsed.assistantText;
      }),
    );
  },
);

export const runTrial = Effect.fnUntraced(function* (
  req: TrialRequest,
): Effect.fn.Return<TrialTrace, SkillEvalHarnessFailed, ChildProcessSpawner.ChildProcessSpawner> {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const agent: AgentKind = req.agent ?? "claude";
      const server = yield* req.serverPool.prepareForScene(req.scene.server);
      const trialDir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "live-mindmap-skill-eval-"))),
        (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
      );
      const { workDir, binDir, configPath, logPath, codexHome } = prepareTrialWorkspace(trialDir, req, server);
      const env = agent === "codex"
        ? buildCodexEnv(binDir, configPath, codexHome)
        : buildClaudeEnv(binDir, configPath);

      const turns: TurnTrace[] = [];
      let sessionId: string | null = null;
      let callOffset = 0;
      let totalCostUsd = 0;
      let totalInputTokens = 0;
      let totalCachedInputTokens = 0;
      let totalOutputTokens = 0;

      for (const [turnIndex, rule] of req.scene.turns.entries()) {
        const parsed: ParsedTurn = agent === "codex"
          ? yield* runCodexTurn({
              prompt: rule.userPrompt,
              model: req.model,
              sessionId,
              workDir,
              env,
            })
          : yield* runClaudeTurn({
              prompt: rule.userPrompt,
              model: req.model ?? "claude-sonnet-5-5",
              sessionId,
              workDir,
              env,
            });
        if (parsed.sessionId !== null) sessionId = parsed.sessionId;
        const { calls, nextOffset } = readNewCalls(logPath, callOffset, turnIndex);
        callOffset = nextOffset;
        totalCostUsd += parsed.costUsd;
        totalInputTokens += parsed.inputTokens ?? 0;
        totalCachedInputTokens += parsed.cachedInputTokens ?? 0;
        totalOutputTokens += parsed.outputTokens ?? 0;
        turns.push({ turnIndex, parsed, calls });
      }

      return {
        sceneId: req.scene.id,
        arm: req.armLabel,
        runIndex: req.runIndex,
        turns,
        totalCostUsd,
        ...(totalInputTokens > 0 || totalOutputTokens > 0
          ? { totalInputTokens, totalCachedInputTokens, totalOutputTokens }
          : {}),
      } satisfies TrialTrace;
    }),
  );
});
