import { Option } from "effect";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Menu, Slider, Tooltip } from "effect/ui/kit";
import { KIND_COLOR } from "../../kinds.ts";
import { rateItemLabel } from "../../reviewPlayback.ts";
import { chapterNameAt, formatHms, type Chapter } from "../../reviewTimeline.ts";
import type { Context } from "./context.ts";
import { CaptionsOffIcon, CaptionsOnIcon, CheckIcon, PauseIcon, PlayIcon, SideIcon, SpeedIcon, StepIcon, VolumeHighIcon, VolumeLowIcon, VolumeOffIcon } from "./icons.ts";
import type { ReviewModel } from "./main.ts";
import { ReviewMessage, type TooltipKey } from "./message.ts";
import { ObserveSeekPointer } from "./mount.ts";

type H = Html.H<ReviewMessage>;

export const SEEK_SLIDER_ID = "review-seek";
export const VOLUME_SLIDER_ID = "review-volume";
export const RATE_MENU_ID = "review-rate-menu";
export const SEEK_STEP_SECONDS = 1;
export const VOLUME_STEP = 0.05;

export const tooltipId = (key: TooltipKey): string => `review-tip-${key}`;

const pct = (fraction: number): string => `${fraction * 100}%`;

const volumeIcon = (h: H, muted: boolean, volume: number): View.Content<ReviewMessage> => (muted || volume === 0 ? VolumeOffIcon(h) : volume < 0.5 ? VolumeLowIcon(h) : VolumeHighIcon(h));

type Align = "start" | "end";

const barButton = (
  h: H,
  model: ReviewModel,
  key: TooltipKey,
  align: Align,
  label: string,
  message: ReviewMessage,
  icon: View.Content<ReviewMessage>,
  text: string,
  extra?: { readonly pressed?: boolean; readonly id?: string; readonly expanded?: boolean; readonly controls?: string },
): View.Content<ReviewMessage, Html.Host> =>
  Tooltip(h, {
    key: tooltipId(key),
    props: { open: Option.contains(model.openTooltip, key), delay: 0, side: "top", align, describesTrigger: true },
    onEmit: (event) =>
      event._tag === "RequestedOpen"
        ? ReviewMessage.RequestedOpenTooltip({ tooltipId: key })
        : ReviewMessage.RequestedCloseTooltip({ tooltipId: key }),
    view: (parts) =>
      h.span.class("review-bar__anchor").children(
        parts.trigger(
          h.button
            .attr("type", "button")
            .attr("id", extra?.id)
            .class("review-bar__button")
            .attr("aria-label", label)
            .attr("aria-pressed", extra?.pressed === undefined ? undefined : `${extra.pressed}`)
            .attr("aria-expanded", extra?.expanded === undefined ? undefined : `${extra.expanded}`)
            .attr("aria-controls", extra?.controls)
            .on("click", message)
            .children(icon),
        ),
        parts.open ? parts.positioner(h.div.class("ui-positioner review-tip-positioner").children(parts.popup(h.div.class("review-tip").children(text)))) : null,
      ),
  });

const seekBar = (context: Context, model: ReviewModel, h: H): View.Content<ReviewMessage, Html.Host> => {
  const duration = context.playback.duration;
  const time = model.playback.time;
  const chapters = context.chapters;
  const whole = chapters.length === 0 || duration <= 0;
  const segments: readonly Chapter[] = whole ? [{ topic: "", name: "", start: 0, end: duration }] : chapters;
  const maybePointer = model.maybeSeekPointer;
  const previewTime = Option.match(maybePointer, { onNone: () => time, onSome: (fraction) => fraction * duration });
  return Slider(h, {
    key: SEEK_SLIDER_ID,
    props: { value: time, min: 0, max: duration, step: SEEK_STEP_SECONDS },
    onEmit: (event) =>
      event._tag === "Moved"
        ? ReviewMessage.ChangedSeekValue({ value: typeof event.value === "number" ? event.value : (event.value[0] ?? 0) })
        : undefined,
    view: (parts) =>
      parts.root(
        h.div
          .id(SEEK_SLIDER_ID)
          .class("review-seek")
          .attr("data-pointing", Option.isSome(maybePointer) ? "" : undefined)
          .on("pointerdown", ReviewMessage.PressedSliderPointer())
          .onMount(ObserveSeekPointer())
          .children(
            parts.control(
              h.div.class("review-slider-hit").children(
                parts.track(
                  h.div.class("review-seek__track").children(
                    segments.map((c) => {
                      const len = c.end - c.start;
                      const filled = whole ? (duration > 0 ? Math.min(1, time / duration) : 0) : len > 0 ? Math.min(1, Math.max(0, (time - c.start) / len)) : 0;
                      return h.div
                        .key(String(c.start))
                        .class("review-seek__chapter")
                        .style(whole ? { left: "0", width: "100%" } : { left: pct(c.start / duration), width: `calc(${pct(len / duration)} - 2px)` })
                        .children(h.div.class("review-seek__progress").style({ width: pct(filled) }));
                    }),
                    duration > 0
                      ? context.marks.map((mark, index) =>
                          h.span.key(String(index)).class("review-seek__mark").style({ left: pct(mark.at / duration), background: KIND_COLOR[mark.kind] }),
                        )
                      : null,
                  ),
                ),
                parts.thumb({
                  element: h.div.class("review-seek__thumb"),
                  input: h.input.attr("aria-label", "時刻"),
                }),
              ),
            ),
            h.div
              .class("review-seek__preview")
              .style({ left: pct(duration > 0 ? previewTime / duration : 0) })
              .children(
                h.span.class("review-seek__preview-chapter").children(chapterNameAt(chapters, previewTime)),
                h.span.class("review-seek__preview-time").children(formatHms(previewTime)),
              ),
          ),
      ),
  });
};

const volumeControl = (model: ReviewModel, h: H): View.Content<ReviewMessage, Html.Host> => {
  const { muted, volume } = model.playback;
  const label = muted ? "ミュートを戻す" : "ミュート";
  const value = muted ? 0 : volume;
  return h.div.class("review-volume").children(
    barButton(h, model, "mute", "start", label, ReviewMessage.ClickedMute(), volumeIcon(h, muted, volume), `${label}（M）`),
    Slider(h, {
      key: VOLUME_SLIDER_ID,
      props: { value, min: 0, max: 1, step: VOLUME_STEP },
      onEmit: (event) =>
        event._tag === "Moved"
          ? ReviewMessage.ChangedVolumeValue({ value: typeof event.value === "number" ? event.value : (event.value[0] ?? 0) })
          : undefined,
      view: (parts) =>
        parts.root(
          h.div
            .id(VOLUME_SLIDER_ID)
            .class("review-volume__slider")
            .on("pointerdown", ReviewMessage.PressedSliderPointer())
            .children(
              parts.control(
                h.div.class("review-slider-hit").children(
                  parts.track(h.div.class("review-volume__track").children(parts.indicator(h.div.class("review-volume__fill")))),
                  parts.thumb({
                    element: h.div.class("review-volume__thumb"),
                    input: h.input.attr("aria-label", "音量"),
                  }),
                ),
              ),
            ),
        ),
    }),
  );
};

const captionsButton = (model: ReviewModel, h: H, visible: boolean): View.Content<ReviewMessage, Html.Host> => {
  const isOpen = !model.captionsHidden;
  return barButton(
    h,
    model,
    "captions",
    "end",
    "字幕",
    ReviewMessage.ToggledCaptions({ isOpen: !isOpen }),
    isOpen ? CaptionsOnIcon(h) : CaptionsOffIcon(h),
    "字幕（C）",
    { pressed: isOpen, id: "captions-button", expanded: visible, ...(visible ? { controls: "captions-panel" } : {}) },
  );
};

const sideButton = (model: ReviewModel, h: H): View.Content<ReviewMessage, Html.Host> => {
  const isOpen = !model.mapSurface.viewing.sideHidden;
  return barButton(
    h,
    model,
    "side",
    "end",
    "右の列",
    ReviewMessage.ToggledSide({ isOpen: !isOpen }),
    SideIcon(h, !isOpen),
    "右の列（E）",
    { pressed: isOpen, id: "side-button", expanded: isOpen, ...(isOpen ? { controls: "side-panel" } : {}) },
  );
};

const rateControl = (context: Context, model: ReviewModel, h: H): View.Content<ReviewMessage, Html.Host> => {
  const { rate } = model.playback;
  const duration = context.playback.duration;
  const timesOnly = Option.isSome(context.maybeAudioUrl);
  const items = context.playback.rates.map((r) => ({ value: String(r), label: rateItemLabel(r, duration, timesOnly) }));
  return Tooltip(h, {
    key: tooltipId("rate"),
    props: { open: Option.contains(model.openTooltip, "rate") && !model.rateMenuOpen, delay: 0, side: "top", align: "end", describesTrigger: true },
    onEmit: (event) =>
      event._tag === "RequestedOpen"
        ? ReviewMessage.RequestedOpenTooltip({ tooltipId: "rate" })
        : ReviewMessage.RequestedCloseTooltip({ tooltipId: "rate" }),
    view: (tipParts) =>
      h.span.class("review-bar__anchor").children(
        Menu(h, {
          key: RATE_MENU_ID,
          props: { open: model.rateMenuOpen, items, side: "top", align: "end" },
          onEmit: (event) => {
            if (event._tag === "RequestedOpen") return ReviewMessage.RequestedOpenRateMenu();
            if (event._tag === "RequestedClose") return ReviewMessage.RequestedCloseRateMenu();
            if (event._tag === "Picked") return ReviewMessage.SelectedRate({ rate: Number(event.value) });
            return undefined;
          },
          view: (parts) =>
            h.div.class("review-rate").children(
              parts.trigger({
                element: tipParts.trigger(
                  h.button
                    .attr("type", "button")
                    .class("review-bar__button review-rate__button")
                    .attr("aria-label", "再生の速さ")
                    .children(h.span.class("review-contents").children(SpeedIcon(h), h.span(`${rate}×`))),
                ),
              }),
              parts.mounted ? parts.backdrop(h.div.class("review-rate__backdrop")) : null,
              parts.mounted
                ? parts.positioner(
                    h.div.class("ui-positioner").children(
                      parts.popup(
                        h.div.class("review-rate__menu").children(
                          parts.list(
                            h.div.children(
                              items.map((item) => {
                                const itemRate = Number(item.value);
                                return parts.item({
                                  element: h.div
                                    .key(item.value)
                                    .class("review-rate__item")
                                    .children(
                                      h.span
                                        .class("review-contents")
                                        .children(
                                          h.span.class("review-rate__check").children(itemRate === rate ? CheckIcon(h) : null),
                                          item.label,
                                        ),
                                    ),
                                  value: item.value,
                                });
                              }),
                            ),
                          ),
                        ),
                      ),
                    ),
                  )
                : null,
            ),
        }),
        tipParts.open ? tipParts.positioner(h.div.class("ui-positioner review-tip-positioner").children(tipParts.popup(h.div.class("review-tip").children("速さ（< >）")))) : null,
      ),
  });
};

export const controlsView = (context: Context, model: ReviewModel, topicName: string, h: H, captionsVisible: boolean): View.Content<ReviewMessage, Html.Host> => {
  const { time, playing } = model.playback;
  const duration = context.playback.duration;
  const rates = context.playback.rates;
  const playLabel = playing ? "止める" : "再生";
  return h.div.class("review-controls").children(
    seekBar(context, model, h),
    h.div.class("review-bar").children(
      barButton(h, model, "prev", "start", "反映 1 つ戻る", ReviewMessage.ClickedPrev(), StepIcon(h, "prev"), "反映 1 つ戻る（,）"),
      barButton(h, model, "toggle", "start", playLabel, ReviewMessage.ClickedToggle(), playing ? PauseIcon(h) : PlayIcon(h), `${playLabel}（Space・K）`),
      barButton(h, model, "next", "start", "反映 1 つ進む", ReviewMessage.ClickedNext(), StepIcon(h, "next"), "反映 1 つ進む（.）"),
      Option.isSome(context.maybeAudioUrl) ? volumeControl(model, h) : null,
      h.span.class("review-bar__time").children(formatHms(time), h.span.class("review-bar__duration").children(` / ${formatHms(duration)}`)),
      h.span.class("review-bar__topic").children(topicName),
      h.div.class("review-bar__end").children(
        captionsButton(model, h, captionsVisible),
        rates.length > 1 ? rateControl(context, model, h) : null,
        sideButton(model, h),
      ),
    ),
  );
};
