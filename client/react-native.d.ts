/**
 * Minimal React Native type declarations for this repository's local typecheck.
 * The Paseo host supplies the real react-native runtime at bundle evaluation time;
 * runtime packages are intentionally not added to this plugin's dependencies.
 */
declare module "react-native" {
  import type { ComponentType } from "react";

  export const View: ComponentType<any>;
  export const Text: ComponentType<any>;
  export const Pressable: ComponentType<any>;
  export const ScrollView: ComponentType<any>;
  export const Modal: ComponentType<any>;
  export function useWindowDimensions(): { width: number; height: number; scale: number; fontScale: number };
  export const Platform: {
    OS: string;
    Version?: string;
    select?: <T>(options: Record<string, T>) => T;
  };
  export const AppState: {
    currentState: string | null;
    addEventListener(type: string, handler: (state: string) => void): { remove(): void };
  };
}
