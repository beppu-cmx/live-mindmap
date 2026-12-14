import type { Command, Component as UiComponent } from "effect/ui";
import { Option, Schema } from "effect";
import { Mount, UiStruct, type View } from "effect/ui";
import { Collapsible } from "effect/ui/kit";
import { HtmlCommand, type Html } from "effect/ui/html";
import { DiffUpdateState, SelfPaused } from "../../../../server/src/core/index.ts";
import { CAPTION_BUBBLE_WIDTH, Captions, DisplayBubble, NO_CAPTIONS } from "../../captions.ts";
import { intakeNoticeText, RESUMED_NOTICE_MS } from "../../intake.ts";
import { RequestSpeakerName, WaitIntakeNoticeDismissal } from "./command.ts";
import { IntakeStatus, SessionLayoutMessage } from "./message.ts";
import { CAPTION_ID_KEY, SlideCaptions } from "./mount.ts";
import { NameInput, SPEAKER_NAME_COLORS, speakerNameCell } from "./speakerName.ts";

const NameEdit = Schema.Struct({ bubble: DisplayBubble, label: Schema.String, draft: Schema.String });
type NameEdit = typeof NameEdit.Type;

export const SessionLayoutModel = Schema.Struct({
  captions: Captions,
  captionsHidden: Schema.Boolean,
  intake: Schema.Option(IntakeStatus),
  intakeVersion: Schema.Finite,
  intakeNotice: Schema.Option(Schema.String),
  screenNotice: Schema.Option(Schema.String),
  tapNotice: Schema.Option(Schema.String),
  discussionNotice: Schema.Option(Schema.String),
  viewingNotice: Schema.Option(Schema.String),
  diffUpdate: Schema.Option(DiffUpdateState),
  selfPaused: SelfPaused,
  local: Schema.Boolean,
  nameEdit: Schema.Option(NameEdit),
});
export type SessionLayoutModel = typeof SessionLayoutModel.Type;

export const init = (): SessionLayoutModel => ({
  captions: NO_CAPTIONS,
  captionsHidden: false,
  intake: Option.none(),
  intakeVersion: 0,
  intakeNotice: Option.none(),
  screenNotice: Option.none(),
  tapNotice: Option.none(),
  discussionNotice: Option.none(),
  viewingNotice: Option.none(),
  diffUpdate: Option.none(),
  selfPaused: false,
  local: false,
  nameEdit: Option.none(),
});

type Return = {
  readonly model: SessionLayoutModel;
  readonly commands?: ReadonlyArray<Command.Command<SessionLayoutMessage | UiComponent.Noop, never>>;
};

export const update = (model: SessionLayoutModel, message: SessionLayoutMessage): Return =>
  SessionLayoutMessage.match(message, {
    ChangedCaptions: ({ captions }) => ({ model: UiStruct.evolve(model, { captions }) }),
    CompletedSlideCaptions: () => ({ model }),
    ToggledCaptions: ({ isOpen }) => ({ model: UiStruct.evolve(model, { captionsHidden: !isOpen }) }),
    ReceivedSelfPause: ({ selfPaused }) => ({ model: UiStruct.evolve(model, { selfPaused }) }),
    ReceivedDiffUpdate: ({ state }) => ({ model: UiStruct.evolve(model, { diffUpdate: state }) }),
    ReceivedSessionMode: ({ local }) => ({ model: UiStruct.evolve(model, { local }) }),
    ReceivedIntakeStatus: ({ status }) => {
      if (Option.contains(model.intake, status)) return { model };
      const text = intakeNoticeText({ previous: Option.getOrNull(model.intake), current: status, msSinceChange: 0 });
      const nextText = Option.fromNullishOr(text);
      const version = model.intakeVersion + 1;
      const next = UiStruct.evolve(model, {
        intake: Option.some(status),
        intakeNotice: nextText,
        intakeVersion: version,
      });
      if (Option.isSome(nextText) && status === "running") {
        return { model: next, commands: [WaitIntakeNoticeDismissal.make({ version, durationMs: RESUMED_NOTICE_MS })] };
      }
      return { model: next };
    },
    DismissedIntakeNotice: ({ version }) =>
      model.intakeVersion === version
        ? { model: UiStruct.evolve(model, { intakeNotice: Option.none() }) }
        : { model },
    ReceivedScreenNotice: ({ text }) => ({ model: UiStruct.evolve(model, { screenNotice: text }) }),
    ReceivedDiscussionNotice: ({ text }) => ({ model: UiStruct.evolve(model, { discussionNotice: text }) }),
    ReceivedTapNotice: ({ text }) => ({ model: UiStruct.evolve(model, { tapNotice: text }) }),
    PressedSpeakerName: ({ bubbleId, label }) => {
      const bubble = model.captions.bubbles.find((b) => b.id === bubbleId);
      return bubble === undefined
        ? { model }
        : { model: UiStruct.evolve(model, { nameEdit: Option.some({ bubble, label, draft: "" }) }), commands: [HtmlCommand.focus(NameInput, () => SessionLayoutMessage.CompletedFocusSpeakerNameInput())] };
    },
    ChangedSpeakerNameDraft: ({ draft }) => ({ model: UiStruct.evolve(model, { nameEdit: Option.map((edit: NameEdit) => ({ ...edit, draft })) }) }),
    SubmittedSpeakerName: () =>
      Option.match(model.nameEdit, {
        onNone: () => ({ model }),
        onSome: ({ label, draft }) => {
          const closed = UiStruct.evolve(model, { nameEdit: Option.none() });
          return draft.trim() === "" ? { model: closed } : { model: closed, commands: [RequestSpeakerName.make({ label, name: draft })] };
        },
      }),
    CancelledSpeakerName: () => ({ model: UiStruct.evolve(model, { nameEdit: Option.none() }) }),
    CompletedRequestSpeakerName: () => ({ model }),
    CompletedFocusSpeakerNameInput: () => ({ model }),
    ChangedViewingMode: ({ mode }) => ({ model: UiStruct.evolve(model, { viewingNotice: viewingText(mode) }) }),
  });

const MANUAL_TEXT = "動かしています・議題が変わるか Esc で今の議題へ・? でキー一覧";
const OVERVIEW_TEXT = "全体を見ています・F で変わったところへ・Esc で戻る・? でキー一覧";
const DIFF_TEXT = "変わったところを見ています・Esc で戻る・? でキー一覧";
export const viewingText = (mode: "auto" | "manual" | "overview" | "diff"): Option.Option<string> =>
  mode === "manual" ? Option.some(MANUAL_TEXT) : mode === "overview" ? Option.some(OVERVIEW_TEXT) : mode === "diff" ? Option.some(DIFF_TEXT) : Option.none();

export type Slots<Msg, R = never> = {
  readonly map: (notice: View.Input<Msg, Html.Host>) => View.Input<Msg, R>;
  readonly keyList?: () => View.Input<Msg, R>;
  readonly side: () => View.Input<Msg, R>;
};

// ToastProvider のフォーカス・ホバーによる延長を避け、取り込みの世代で古い期限を無視する。
const noticeLabels = {
  "discussion-notice": "議論の状態",
  "intake-notice": "音声の取り込み",
  "screen-notice": "共有画面",
  "tap-notice": "相手の音声",
};

const noticeView = <Msg>(h: Html.H<Msg>, className: keyof typeof noticeLabels, notice: Option.Option<string>): View.Input<Msg, Html.Host> =>
  Option.match(notice, {
    onNone: () => null,
    onSome: (text) => h.div.key(className).class(className)
      .attrs({ role: "status", "aria-live": "polite", "aria-label": noticeLabels[className] }).children(text),
  });

const noticeViewP = <Msg>(h: Html.H<Msg>, notice: Option.Option<string>): View.Input<Msg> =>
  Option.match(notice, { onNone: () => null, onSome: (text) => h.p.class("viewing-notice").children(text) });

const bubbleTextView = <Msg>(h: Html.H<Msg>, bubble: DisplayBubble): View.Input<Msg> => {
  const settled = bubble.text.slice(0, bubble.settledLength);
  const pending = bubble.text.slice(bubble.settledLength);
  return pending === ""
    ? [settled]
    : [settled, h.span.class("captions__pending").children(pending, h.span.class("captions__cursor"))];
};

const bubbleRowView = <Msg>(h: Html.H<Msg>, bubble: DisplayBubble, nameEdit: SessionLayoutModel["nameEdit"], toMsg: (m: SessionLayoutMessage) => Msg): View.Content<Msg> =>
  h.div
    .key(bubble.id)
    .class(`captions__row ${bubble.side === "right" ? "captions__row--right" : ""}`)
    .attr(`data-${CAPTION_ID_KEY}`, bubble.id)
    .children(
      speakerNameCell(h, bubble, nameEdit, toMsg),
      h.p
        .class(`captions__bubble ${bubble.side === "right" ? "captions__bubble--right" : ""}`)
        .style({ "--speaker-name-color": SPEAKER_NAME_COLORS[bubble.colorIndex] ?? SPEAKER_NAME_COLORS[0] })
        .children(bubbleTextView(h, bubble)),
    );

function rowsWithEditedBubblePinnedFirst(model: SessionLayoutModel): ReadonlyArray<DisplayBubble> {
  const { bubbles } = model.captions;
  return Option.match(model.nameEdit, {
    onNone: () => bubbles,
    onSome: ({ bubble }) => (bubbles.some((b) => b.id === bubble.id) ? bubbles : [bubble, ...bubbles]),
  });
}

export const captionsVisible = (model: SessionLayoutModel) => !model.captionsHidden && rowsWithEditedBubblePinnedFirst(model).length > 0;

function captionsView<Msg>(h: Html.H<Msg>, model: SessionLayoutModel, toMsg: (m: SessionLayoutMessage) => Msg): View.Input<Msg, Html.Host> {
  const bubbles = rowsWithEditedBubblePinnedFirst(model);
  if (!captionsVisible(model)) return null;
  return Collapsible(h, {
    key: "captions",
    props: { open: !model.captionsHidden },
    view: (parts) => parts.panel(
      h.div.id("captions-panel")
        .class("captions")
        .attr("aria-live", "polite")
        .style({ "--caption-bubble-ratio": String(CAPTION_BUBBLE_WIDTH) })
        .onMount(Mount.map(SlideCaptions(), toMsg)),
    )!.children(bubbles.map((bubble) => bubbleRowView(h, bubble, model.nameEdit, toMsg))),
  });
}

function localModeViews<Msg>(h: Html.H<Msg>, model: SessionLayoutModel): View.Input<Msg> {
  if (!model.local) return [];
  const status = Option.map(model.diffUpdate, (state) => state.status);
  const suffix = Option.match(status, {
    onNone: () => "",
    onSome: (s) => (s === "restarting" ? "・マップの更新を再開しています" : s === "stopped" ? "・マップの更新が止まっています" : ""),
  });
  const dataStatus = Option.getOrUndefined(status);
  return [
    h.div.class("local-mode-line").attr("data-status", dataStatus).attr("aria-hidden", "true"),
    h.div.class("local-mode-notice").attr("data-status", dataStatus).attr("role", "status").children(`ローカルモード・Apple Intelligence${suffix}`),
  ];
}

const SELF_PAUSE_TEXT = { 手動: "自分を休止中（M で再開）", 自動: "自分を休止中（会議アプリがマイクを使っていない）" } as const;
const selfPauseView = <Msg>(h: Html.H<Msg>, model: SessionLayoutModel): View.Input<Msg> =>
  model.selfPaused ? h.div.class("self-pause-notice").attr("aria-live", "polite").children(SELF_PAUSE_TEXT[model.selfPaused]) : null;

const diffUpdateView = <Msg>(h: Html.H<Msg>, model: SessionLayoutModel): View.Input<Msg> =>
  Option.match(model.diffUpdate, {
    onNone: () => null,
    onSome: (state) =>
      state.status === "paused"
        ? h.div.class("diff-update-notice").attr("role", "status").children(`マップの更新が止まっています（${state.reason}）`)
        : null,
  });

export const view = <Msg, R = never>(
  h: Html.H<Msg>,
  model: SessionLayoutModel,
  slots: Slots<Msg, R>,
  toMsg: (message: SessionLayoutMessage) => Msg,
): View.Content<Msg, R | Html.Host> =>
  h.div
    .class(model.local ? "layout layout--local" : "layout")
    .children(
      localModeViews(h, model),
      h.div.key("map").class("map").children(slots.map(noticeView(h, "discussion-notice", model.discussionNotice)), noticeViewP(h, model.viewingNotice), slots.keyList?.() ?? null),
      captionsView(h, model, toMsg),
      noticeView(h, "intake-notice", model.intakeNotice),
      noticeView(h, "screen-notice", model.screenNotice),
      noticeView(h, "tap-notice", model.tapNotice),
      selfPauseView(h, model),
      diffUpdateView(h, model),
      slots.side(),
    );
