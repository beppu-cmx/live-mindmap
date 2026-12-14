import { Option } from "effect";
import type { View } from "effect/ui";
import { Collapsible } from "effect/ui/kit";
import type { Html } from "effect/ui/html";
import { formatClock } from "../../changes.ts";
import { evidenceOf, type Evidence } from "../../evidence.ts";
import { todoAssignee } from "../../../../server/src/core/index.ts";
import type { MapSurfaceModel } from "../mapSurface/main.ts";
import { MapSurfaceMessage } from "../mapSurface/message.ts";

function evidenceBody<Msg>(h: Html.H<Msg>, { node, remarks }: Evidence): View.Input<Msg> {
  const status = node.kind === "論点" ? node.pointStatus : node.kind === "案" ? node.planStatus : undefined;
  return [
    h.p.class("evidence__meta").children(h.span.class("evidence__kind").children(node.kind), status ? h.span.class("evidence__status").children(status) : null),
    h.p.class("evidence__text").children(node.text),
    remarks.length === 0
      ? h.p.class("evidence__empty").children("根拠の発言はありません")
      : h.ul.children(
          remarks.map((r) =>
            h.li
              .key(r.id)
              .class("evidence__remark")
              .children(
                h.span.class("evidence__time").children(`${formatClock(r.start)}〜${formatClock(r.end)}`),
                h.span.class("evidence__track").children(r.track),
                h.span.class("evidence__remark-text").children(r.text),
              ),
          ),
        ),
  ];
}

function evidencePanel<Msg>(h: Html.H<Msg>, model: MapSurfaceModel, toMsg: (m: MapSurfaceMessage) => Msg): View.Content<Msg> {
  const selectedId = Option.getOrUndefined(model.viewing.selection)?.id ?? null;
  const evidence = selectedId === null ? null : evidenceOf(model.snapshot, selectedId, Option.getOrUndefined(model.viewing.humanFolds));
  return h.section
    .class("evidence")
    .attr("aria-labelledby", "evidence-heading")
    .children(
      h.h2.id("evidence-heading").children(evidence?.node.origin === "会議の外" ? "この語が話された発言" : "根拠"),
      selectedId === null ? null : h.button.attr("type", "button").class("side__close").on("click", toMsg(MapSurfaceMessage.ClickedEvidenceClose())).children("閉じる"),
      selectedId === null
        ? h.p.class("evidence__empty").children("ノードを選ぶと、根拠の発言が出ます")
        : evidence === null
          ? h.p.class("evidence__empty").children("選んだノードは今のマップにありません")
          : evidenceBody(h, evidence),
    );
}

function todoList<Msg>(h: Html.H<Msg>, model: MapSurfaceModel, toMsg: (m: MapSurfaceMessage) => Msg): View.Content<Msg> {
  const todos = model.snapshot.nodes.filter((n) => n.kind === "TODO");
  return h.section
    .class("todos")
    .attr("aria-labelledby", "todos-heading")
    .children(
      h.h2.id("todos-heading").children("TODO"),
      todos.length === 0
        ? h.p.class("todos__empty").children("TODO はまだありません")
        : h.ul.children(
            todos.map((node) => {
              const at = model.snapshot.changes.find((c) => c.node === node.id && c.change === "追加")?.at;
              const who = todoAssignee(node, model.speakerNames);
              return h.li
                .key(node.id)
                .class("todos__item")
                .children(
                  h.button
                    .attr("type", "button")
                    .class("todos__button")
                    .on("click", toMsg(MapSurfaceMessage.ClickedChangeItem({ nodeId: node.id })))
                    .children(
                      at === undefined ? null : h.time.class("todos__time").children(formatClock(at)),
                      who === null ? null : h.span.class("todos__assignee").children(who),
                      node.due === undefined ? null : h.span.class("todos__due").children(node.due),
                      h.span.class("todos__text").children(node.text),
                    ),
                );
            }),
          ),
    );
}

function changeList<Msg>(h: Html.H<Msg>, model: MapSurfaceModel, toMsg: (m: MapSurfaceMessage) => Msg): View.Content<Msg> {
  return h.aside
    .class("changes")
    .attr("aria-labelledby", "changes-heading")
    .children(
      h.h2.id("changes-heading").children("変わったこと"),
      h.ul.children(
        [...model.snapshot.changes].reverse().map((c) =>
          h.li
            .key(`${c.round}-${c.node}-${c.change}`)
            .class("changes__item")
            .children(
              h.button
                .attr("type", "button")
                .class("changes__button")
                .on("click", toMsg(MapSurfaceMessage.ClickedChangeItem({ nodeId: c.node })))
                .children(
                  h.time.class("changes__time").children(formatClock(c.at)),
                  h.span.class("changes__type").children(c.change),
                  h.span.class("changes__kind").children(c.kind),
                  h.span.class("changes__text").children(c.text),
                ),
            ),
        ),
      ),
    );
}

export const view = <Msg>(h: Html.H<Msg>, model: MapSurfaceModel, toMsg: (message: MapSurfaceMessage) => Msg): View.Input<Msg, Html.Host> => {
  const selected = Option.isSome(model.viewing.selection);
  const children = () => [evidencePanel(h, model, toMsg), todoList(h, model, toMsg), changeList(h, model, toMsg)];
  if (model.viewing.sideHidden) {
    return selected ? h.div.id("side-panel").class("side side--selected side--hidden").children(children()) : null;
  }
  return Collapsible(h, {
    key: "side-panel",
    props: { open: true },
    view: (parts) => parts.panel(h.div.id("side-panel").class(selected ? "side side--selected" : "side"))!.children(children()),
  });
};
