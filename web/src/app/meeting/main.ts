import { appHead } from "../appHead.ts";
import { SessionLayoutMessage as LayoutMessage } from "../sessionLayout/message.ts";
import type { Command, Component as UiComponent } from "effect/ui";
import { isMapSurfaceEvent } from "../mapSurface/message.ts";
import { Option, Schema, Struct } from "effect";
import { UiStruct, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { displayBubbles } from "../../captions.ts";
import { keyListView } from "../keys/keyList.ts";
import type { KeyId } from "../keys/table.ts";
import { LiveFeedModel, init as liveFeedInit, update as liveFeedUpdate } from "../liveFeed/main.ts";
import { MapSurfaceModel, MapSurfaceStored, init as mapSurfaceInit, toStored as mapSurfaceToStored, update as mapSurfaceUpdate, view as mapSurfaceView } from "../mapSurface/main.ts";
import { MapSurfaceMessage } from "../mapSurface/message.ts";
import { plainKey, surfaceKeys, type KeyHandler } from "../mapSurface/keys.ts";
import { Flags, startingSurface, WIDE } from "../startFlags.ts";
import { SessionLayoutModel, init as sessionLayoutInit, update as sessionLayoutUpdate, view as sessionLayoutView, viewingText as sessionLayoutViewingText } from "../sessionLayout/main.ts";
import { view as sidePanelView } from "../sidePanel/main.ts";
import { RequestSelfPause } from "./command.ts";
import { MeetingMessage, Controls, isControl, isSessionLayoutEvent } from "./message.ts";
import { subscriptions } from "./subscription.ts";

const Session = Schema.Struct({
  mapSurface: MapSurfaceStored,
  sessionLayout: SessionLayoutModel.mapFields(Struct.omit(["captions", "screenNotice", "tapNotice", "discussionNotice", "viewingNotice", "local", "diffUpdate", "selfPaused"])),
  keyListOpen: Schema.Boolean,
});

export const MeetingModel = Schema.Struct({ feed: LiveFeedModel, isMac: Schema.Boolean, startsNarrow: Schema.Boolean, session: Schema.Option(Session) });
export type MeetingModel = typeof MeetingModel.Type;
type SessionModel = typeof Session.Type;
type Return = {
  readonly model: MeetingModel;
  readonly commands?: ReadonlyArray<Command.Command<MeetingMessage | UiComponent.Noop, never>>;
};

export const init = (isMac: boolean, { startsNarrow }: Flags = WIDE): MeetingModel => ({ feed: liveFeedInit(), isMac, startsNarrow, session: Option.none() });

const surfaceOf = (feed: LiveFeedModel, session: SessionModel): Option.Option<MapSurfaceModel> =>
  Option.map(feed.snapshot, (snapshot) => ({ mode: "live" as const, snapshot, speakerNames: feed.speakerNames, ...session.mapSurface }));
export const meetingLayout = (feed: LiveFeedModel, session: SessionModel): SessionLayoutModel => ({
  ...session.sessionLayout,
  viewingNotice: sessionLayoutViewingText(session.mapSurface.camera.mode),
  local: feed.local,
  diffUpdate: feed.diffUpdate,
  selfPaused: feed.selfPaused,
  screenNotice: feed.screenNotice,
  tapNotice: feed.tapNotice,
  discussionNotice: feed.discussionNotice,
  captions: { _tag: "Bubbles", bubbles: displayBubbles(feed.captions, feed.captions.clock, feed.speakerNames) },
});

const stripLayout = (layout: SessionLayoutModel): SessionModel["sessionLayout"] => {
  const { captions: _captions, screenNotice: _screen, tapNotice: _tap, discussionNotice: _discussion, viewingNotice: _viewing, local: _local, selfPaused: _pause, diffUpdate: _diff, ...rest } = layout;
  return rest;
};

const applyLayout = (model: MeetingModel, event: LayoutMessage): Return => {
  if (Option.isNone(model.session)) return { model };
  const session = model.session.value;
  const { model: layout, ...effects } = sessionLayoutUpdate(meetingLayout(model.feed, session), event);
  return { ...effects, model: { ...model, session: Option.some({ ...session, sessionLayout: stripLayout(layout) }) } };
};

const applySurface = (model: MeetingModel, event: MapSurfaceMessage): Return => {
  if (Option.isNone(model.session)) return { model };
  const session = model.session.value;
  const surface = surfaceOf(model.feed, session);
  if (Option.isNone(surface)) return { model };
  const next = mapSurfaceUpdate(surface.value, event);
  const updated = { ...model, session: Option.some({ ...session, mapSurface: mapSurfaceToStored(next.model) }) };
  return next.commands ? { model: updated, commands: next.commands } : { model: updated };
};

const withKeyList = (model: MeetingModel, keyListOpen: boolean): MeetingModel =>
  UiStruct.evolve(model, { session: Option.map((s: SessionModel) => ({ ...s, keyListOpen })) });

const received = (model: MeetingModel, feed: LiveFeedModel): Return => {
  const before = model.feed;
  const withFeed = UiStruct.evolve(model, { feed });
  if (Option.isNone(withFeed.session)) {
    if (Option.isNone(feed.snapshot)) return { model: withFeed };
    const surface = startingSurface(mapSurfaceInit(feed.snapshot.value, "live", model.isMac), { startsNarrow: model.startsNarrow });
    const layout = { ...sessionLayoutInit(), captionsHidden: model.startsNarrow };
    const session: SessionModel = { mapSurface: mapSurfaceToStored(surface), sessionLayout: stripLayout(layout), keyListOpen: false };
    const created = UiStruct.evolve(withFeed, { session: Option.some(session) });
    return applyLayout(created, LayoutMessage.ReceivedIntakeStatus({ status: feed.intake }));
  }
  const reflected = Option.isSome(before.snapshot) && Option.isSome(feed.snapshot) && before.snapshot.value !== feed.snapshot.value
    ? applySurface(model, MapSurfaceMessage.ChangedSnapshot({ snapshot: feed.snapshot.value }))
    : { model };
  const next = { ...reflected.model, feed };
  if (before.intake === feed.intake) return { ...reflected, model: next };
  const intake = applyLayout(next, LayoutMessage.ReceivedIntakeStatus({ status: feed.intake }));
  if (!reflected.commands) return intake;
  return { model: intake.model, commands: [...reflected.commands, ...(intake.commands ?? [])] };
};

const inert: KeyHandler<MeetingModel, Return> = (model) => ({ model });
const keyListOpen = (model: MeetingModel) => Option.exists(model.session, (s) => s.keyListOpen);
const toggledCaptions = (model: MeetingModel): MeetingModel => UiStruct.evolve(model, { session: Option.map((s: SessionModel) => ({ ...s, sessionLayout: { ...s.sessionLayout, captionsHidden: !s.sessionLayout.captionsHidden } })) });

const KEY_HANDLERS: Record<KeyId, KeyHandler<MeetingModel, Return>> = {
  ...surfaceKeys(applySurface),
  Escape: (model, modifiers) => (keyListOpen(model) ? applySurface(withKeyList(model, false), MapSurfaceMessage.ToggledKeyList()) : applySurface(model, MapSurfaceMessage.PressedEscapeKey(modifiers))),
  C: plainKey((model) => ({ model: toggledCaptions(model) })),
  "?": plainKey((model) => applySurface(withKeyList(model, !keyListOpen(model)), MapSurfaceMessage.ToggledKeyList())),
  Space: inert, K: inert, J: inert, L: inert, ",": inert, ".": inert, "<": inert, ">": inert, Home: inert, End: inert,
  M: plainKey((model) => ({ model, commands: [RequestSelfPause.make({ paused: model.feed.selfPaused === false })] })),
};

export const update = (model: MeetingModel, message: MeetingMessage): Return => {
  if (!isControl(message)) {
    if (isMapSurfaceEvent(message)) return applySurface(model, message);
    if (isSessionLayoutEvent(message)) return applyLayout(model, message);
    return received(model, liveFeedUpdate(model.feed, message).model);
  }
  return Controls.match(message, {
    ClosedKeyList: () => ({ model: withKeyList(model, false) }),
    CompletedRequestSelfPause: () => ({ model }),
    PressedKey: ({ key, metaKey, ctrlKey, altKey }) => (Option.isNone(model.session) ? { model } : KEY_HANDLERS[key](model, { metaKey, ctrlKey, altKey })),
  });
};


export const view = (h: Html.H<MeetingMessage>, model: MeetingModel): View.Content<MeetingMessage, Html.Host> =>
  Option.match(model.session, {
    onNone: () => h.p.class("waiting").children("サーバーを待っています"),
    onSome: (session) => {
      const surface = Option.getOrThrow(surfaceOf(model.feed, session));
      const toMapSurface = (message: MapSurfaceMessage) => message;
      const slots = {
        map: (notice: View.Input<MeetingMessage, Html.Host>) => mapSurfaceView(h, surface, { notice: () => notice }, toMapSurface),
        keyList: () => keyListView(h, session.keyListOpen, "live", () => MeetingMessage.ClosedKeyList()),
        side: () => sidePanelView(h, surface, toMapSurface),
      };
      return sessionLayoutView(h, meetingLayout(model.feed, session), slots, (message) => message);
    },
  });

export const Component = Html.component({
  name: "Meeting",
  props: Schema.Struct({ isMac: Schema.Boolean, startFlags: Schema.optional(Flags), initial: Schema.optional(MeetingModel) }),
  model: MeetingModel,
  message: MeetingMessage,
}).make({
  init: ($) => $.props.initial ?? init($.props.isMac, $.props.startFlags ?? WIDE),
  update: ($, message) => {
    const { model, commands = [] } = update($.model, message);
    return $.set(model).run(...commands);
  },
  subscriptions: ({ model }) => subscriptions(model),
  head: appHead,
  view,
});
