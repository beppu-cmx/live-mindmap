import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Snapshot } from "../../../../server/src/core/index.ts";
import { fitsAllOf, init, MapSurfaceModel, update, view } from "./main.ts";
import { MapSurfaceMessage } from "./message.ts";

export const StillSurfaceEvents = UiSchema.TaggedEnum({ MeasuredFit: { fits: Schema.Option(Schema.Boolean) } });

export const StillSurface = Html.component({
  name: "StillSurface",
  props: Schema.Struct({ snapshot: Snapshot }),
  model: MapSurfaceModel,
  message: MapSurfaceMessage,
  events: StillSurfaceEvents,
}).make({
  init: ($) => init($.props.snapshot, "still", false),
  update: ($, message) => {
    if (message._tag !== "MeasuredMapSurface") return $.model;
    const { model } = update($.model, message);
    return $.set(model).emit(StillSurfaceEvents.MeasuredFit({ fits: fitsAllOf(model) }));
  },
  view: (h, model) => view(h, model, { notice: () => null }, (event) => event),
});
