/**
 * Minimal react-native stand-in for node-side structural rendering — canonical-v3 G2 core.
 * Host primitives are opaque string host components: react-test-renderer keeps them in
 * the rendered tree with their props, which is exactly what the structure walker needs.
 * No native behavior is simulated; layout/flex correctness is out of scope (COMMON §3.1
 * rule 5 stays a static/human review item).
 * v3-r2: export surface covers every react-native value imported by the 11 repos'
 * client code (survey: selftest/out/survey-rn-imports.txt).
 */
import { createElement } from "react";
import { harness } from "./harness-state";

export const View = "View";
export const Text = "Text";
export const Pressable = "Pressable";
export const ScrollView = "ScrollView";
export const Switch = "Switch";
export const TextInput = "TextInput";
export const ActivityIndicator = "ActivityIndicator";
export const FlatList = "FlatList";

/** RN Modal: renders children in a marker node when visible (default true). */
export function Modal(props: any) {
  if (props?.visible === false) return null;
  return createElement("Modal", props, props?.children);
}

const appStateListeners = new Set<(state: string) => void>();
export const AppState = {
  currentState: "active" as string | null,
  addEventListener(type: string, handler: (...args: any[]) => void) {
    if (type === "change") appStateListeners.add(handler);
    return {
      remove() {
        appStateListeners.delete(handler);
      },
    };
  },
  /** Test-only driver for AppState "change" events (R144 visibility tests). */
  __setState(next: string | null) {
    AppState.currentState = next;
    for (const listener of [...appStateListeners]) listener(next ?? "active");
  },
  __reset() {
    AppState.currentState = "active";
    appStateListeners.clear();
  },
  __listenerCount() {
    return appStateListeners.size;
  },
};

export const Share = {
  async share(content: any, _options?: any) {
    harness.shareCalls.push({ content });
    return { action: "sharedAction" };
  },
};

export function useWindowDimensions() {
  return { width: 1280, height: 800, scale: 1, fontScale: 1 };
}

/** Type-only in RN; exported as an inert value so non-`type` imports still link. */
export const GestureResponderEvent = {};

export const StyleSheet = {
  create: <T extends Record<string, unknown>>(styles: T): T => styles,
  flatten: (style: unknown) =>
    Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : (style ?? {}),
};
export const Platform = { OS: "web", select: (options: Record<string, unknown>) => options.web ?? options.default };
export const Dimensions = { get: () => ({ width: 1280, height: 800 }) };
export const I18nManager = { isRTL: false };
