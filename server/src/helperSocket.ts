// ws は、ハンドシェイクの応答と同じ塊で届いたフレームを、open の直後に process.nextTick で流す。
// open を待ってから message を購読すると、その間に流れたフレームが消える。
// そこで、前もって作った Queue へ、new WebSocket と同じ同期区間で message の登録を済ませ、届いたものを流し込む。
import { Cause, Effect, Queue, Schema, Stream, type Scope } from "effect";
import { WebSocket } from "ws";

export class HelperSocketError extends Schema.TaggedError<HelperSocketError>()("HelperSocketError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return `ヘルパーへ接続できません: ${this.reason}`;
  }
}

export type HelperSocket = { events: Stream.Stream<string>; send: (text: string) => Effect.Effect<void> };

export const openHelperSocket = Effect.fnUntraced(function* (
  url: string,
  token: string,
): Effect.fn.Return<HelperSocket, HelperSocketError, Scope.Scope> {
  const queue = yield* Queue.make<string, Cause.Done>();
  const ws = yield* Effect.acquireRelease(
    Effect.callback<WebSocket, HelperSocketError>((resume) => {
      const ws = new WebSocket(url, [token]);
      ws.on("message", (data) => Queue.offerUnsafe(queue, String(data)));
      let opened = false;
      ws.once("open", () => {
        opened = true;
        ws.send(JSON.stringify({ type: "hello", token }), () => {});
        resume(Effect.succeed(ws));
      });
      // 開いた後の error は close が続くだけなので、Queue を終えて読む側へ伝える（未処理の error にしない）
      ws.on("error", (error) => {
        if (opened) Queue.endUnsafe(queue);
        else resume(Effect.fail(new HelperSocketError({ reason: error.message })));
      });
      ws.on("close", () => Queue.endUnsafe(queue));
      return Effect.sync(() => ws.terminate());
    }),
    (ws) =>
      Effect.sync(() => {
        ws.terminate();
        Queue.endUnsafe(queue);
      }),
  );
  const send = (text: string) =>
    Effect.sync(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(text, () => {});
    });
  return { events: Stream.fromQueue(queue), send };
});
