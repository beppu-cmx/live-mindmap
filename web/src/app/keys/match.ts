import { HtmlKeyboard } from "effect/ui/html";
import type { HalfWidthKey } from "../../imeKey.ts";
import type { Binding } from "./table.ts";

const normalize = (key: string): string => {
  const lower = key.toLowerCase();
  return lower === "space" ? " " : lower === "plus" ? "+" : lower;
};

export const shortcutsFor = (bindings: readonly Binding[]) => {
  const match = HtmlKeyboard.shortcuts(bindings.map((message) => {
    const tokens = message.keys.toLowerCase().split("+");
    const key = normalize(tokens.pop()!);
    return {
      key, message, repeat: true,
      shift: tokens.includes("shift"),
      ctrl: tokens.includes("control"),
      alt: tokens.includes("alt"),
      meta: tokens.includes("meta"),
    };
  }));
  return (input: HalfWidthKey, repeat: boolean) => match({
    key: normalize(input.key), code: input.code, shift: input.shiftKey,
    ctrl: input.ctrlKey, alt: input.altKey, meta: input.metaKey, repeat,
    composing: false, editable: false, selectionStart: null, selectionEnd: null,
  });
};
