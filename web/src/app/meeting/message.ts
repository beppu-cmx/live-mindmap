import { mapSurfaceEvents } from "../mapSurface/message.ts";
import { sessionLayoutEvents, type SessionLayoutMessage as SessionLayoutEvent } from "../sessionLayout/message.ts";
import { liveFeedEvents } from "../liveFeed/message.ts";
import { UiSchema } from "effect/ui";
import { pressedKeyFields } from "../keys/message.ts";

const controls = {
  ClosedKeyList: {},
  PressedKey: pressedKeyFields,
  CompletedRequestSelfPause: {},
} as const;

export const Controls = UiSchema.TaggedEnum(controls);
export const MeetingMessage = UiSchema.TaggedEnum({
  ...mapSurfaceEvents,
  ...sessionLayoutEvents,
  ...liveFeedEvents,
  ...controls,
});
export type MeetingMessage = typeof MeetingMessage.Type;

export const isControl = (event: MeetingMessage): event is typeof Controls.Type => Object.hasOwn(controls, event._tag);
export const isSessionLayoutEvent = (event: MeetingMessage): event is SessionLayoutEvent => Object.hasOwn(sessionLayoutEvents, event._tag);
