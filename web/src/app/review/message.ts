import { mapSurfaceEvents } from "../mapSurface/message.ts";
import { sessionLayoutEvents } from "../sessionLayout/message.ts";
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { pressedKeyFields } from "../keys/message.ts";

export const TooltipKey = Schema.Literals(["prev", "toggle", "next", "mute", "captions", "rate", "side"]);
export type TooltipKey = typeof TooltipKey.Type;

const controls = {
  ClickedPrev: {},
  ClickedNext: {},
  ClickedToggle: {},
  TickedFrame: { ms: Schema.Finite },
  UpdatedAudioTime: { time: Schema.Finite },
  EndedAudio: {},
  SucceededPlayAudio: {},
  FailedPlayAudio: { isAborted: Schema.Boolean },
  CompletedPauseAudio: {},
  CompletedSeekAudio: {},
  CompletedWriteAudioSettings: {},
  ChangedSeekValue: { value: Schema.Finite },
  ChangedVolumeValue: { value: Schema.Finite },
  RequestedOpenRateMenu: {},
  RequestedCloseRateMenu: {},
  SelectedRate: { rate: Schema.Finite },
  RequestedOpenTooltip: { tooltipId: TooltipKey },
  RequestedCloseTooltip: { tooltipId: TooltipKey },
  ClosedKeyList: {},
  PressedKey: pressedKeyFields,
  ClickedMute: {},
  ToggledCaptions: { isOpen: Schema.Boolean },
  ToggledSide: { isOpen: Schema.Boolean },
  MovedSeekPointer: { fraction: Schema.Finite },
  LeftSeekPointer: {},
  PressedSliderPointer: {},
  ReleasedSliderPointer: {},
  CancelledSliderPointer: {},
  CompletedReleaseFocus: {},
  CompletedReleaseFocusAfterMenuClose: {},
} as const;

export const ReviewControls = UiSchema.TaggedEnum(controls);
export const ReviewMessage = UiSchema.TaggedEnum({
  ...mapSurfaceEvents,
  ...sessionLayoutEvents,
  ...controls,
});
export type ReviewMessage = typeof ReviewMessage.Type;

export function isReviewControl(event: ReviewMessage): event is typeof ReviewControls.Type {
  return Object.hasOwn(controls, event._tag);
}
