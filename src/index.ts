import { useEffect, useSyncExternalStore } from "react";
import { AppState, Dimensions, Platform } from "react-native";
import { client, type Analytics, type AnalyticsOptions } from "./client.js";
import { observeFatal } from "./fatal.js";

export type { Analytics, AnalyticsOptions, AnalyticsStorage, Issue } from "./client.js";
export type { EventOptions } from "./protocol.js";

export function createAnalytics(options: AnalyticsOptions): Analytics {
  if (Platform.OS !== "ios" && Platform.OS !== "android") return client(options);
  return client(options, {
    platform: Platform.OS,
    get osVersion() {
      return Platform.OS === "android" ? Platform.constants.Release : String(Platform.Version);
    },
    dimensions: () => Dimensions.get("screen"),
    foreground: () => AppState.currentState == null || AppState.currentState === "active",
    observe(listener) {
      const subscription = AppState.addEventListener("change", (status) => listener(status === "active"));
      return () => subscription.remove();
    },
    onFatal: observeFatal,
  });
}

const unavailable = () => undefined;
const inactive = () => unavailable;

export function useAnalyticsEnabled(analytics: Analytics | null | undefined) {
  return useSyncExternalStore(analytics?.subscribe ?? inactive, analytics?.getSnapshot ?? unavailable, unavailable);
}

export function useScreen(analytics: Analytics | null | undefined, name: string | null) {
  const enabled = useAnalyticsEnabled(analytics);
  useEffect(() => {
    if (enabled) analytics?.screen(name);
  }, [analytics, enabled, name]);
}
