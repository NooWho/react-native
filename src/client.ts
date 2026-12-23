import { delivery } from "./delivery.js";
import {
  batchSize, dayOf, eventId, namePattern, prune, queueLimit, randomId, restore, screenPath, screenSize, validRevenue,
  versionPattern, type Action, type App, type EventOptions, type PlatformName, type State,
} from "./protocol.js";

export interface AnalyticsStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem?(key: string): Promise<void>;
}

export type Issue = "configuration" | "screen" | "event" | "random" | "storage" | "overflow" | "delivery";

export interface AnalyticsOptions {
  appId: string;
  bundleId: string;
  version: string;
  mode?: "standard" | "audience";
  source?: string;
  endpoint?: string;
  randomUUID?: () => string;
  storage?: AnalyticsStorage;
  enabled?: boolean;
  captureFatalErrors?: boolean;
  onIssue?: (issue: Issue, status?: number) => void;
}

export interface Analytics {
  screen(name: string | null): void;
  event(name: string, options?: EventOptions): void;
  error(code: string): void;
  isEnabled(): Promise<boolean>;
  getSnapshot(): boolean | undefined;
  subscribe(listener: () => void): () => void;
  setEnabled(enabled: boolean): Promise<void>;
  flush(): Promise<void>;
  dispose(): Promise<void>;
}

export interface Device {
  platform: PlatformName;
  osVersion: string;
  foreground(): boolean;
  dimensions(): { width: number; height: number };
  observe(listener: (active: boolean) => void): () => void;
  onFatal(listener: (code: string) => void): () => void;
}

const defaultEndpoint = "https://collect.noowho.co/collect/app";
const endpointPattern = /^(?:https:\/\/[a-z0-9][a-z0-9.-]*|http:\/\/(?:localhost|127\.0\.0\.1|10\.0\.2\.2|\[::1\]))(?::\d{1,5})?\/[a-z0-9._~/-]+$/i;
const sessionTimeout = 30 * 60 * 1000;

function validConfig(options: AnalyticsOptions, platform: PlatformName, endpoint: string, source?: string) {
  const { appId, bundleId, version, mode = "standard" } = options;
  const bundlePattern = platform === "android"
    ? /^[a-z]\w*(?:\.[a-z]\w*)+$/i
    : /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+$/i;
  return (mode === "standard" || mode === "audience") &&
    typeof appId === "string" && /^[\w-]{1,128}$/.test(appId) &&
    typeof bundleId === "string" && bundleId.length <= 253 && bundlePattern.test(bundleId) &&
    typeof version === "string" && versionPattern.test(version) &&
    (source === undefined || (typeof source === "string" && namePattern.test(source))) &&
    endpoint.length <= 512 && endpointPattern.test(endpoint);
}

export function client(options: AnalyticsOptions, device?: Device): Analytics {
  const { appId, bundleId, version, storage, endpoint = defaultEndpoint, onIssue } = options;
  const audience = options.mode === "audience";
  const source = audience ? undefined : options.source;
  const randomUUID = options.randomUUID ?? (() => globalThis.crypto.randomUUID());
  const configured = device && validConfig(options, device.platform, endpoint, source);
  if (device && !configured) onIssue?.("configuration");
  const key = "Noowho." + device?.platform + "." + appId + "." + bundleId +
    (endpoint === defaultEndpoint ? "" : "." + endpoint);

  let disposed = false;
  let initialized = false;
  let explicit: boolean | undefined;
  let state: State = { batches: [] };
  let transport: ReturnType<typeof delivery> | undefined;
  let unobserve: (() => void) | undefined;
  let removeFatal: (() => void) | undefined;
  let foreground = false;
  let lastActive = 0;
  let page: string | undefined;
  let lastPage: string | undefined;
  let lastDay: string | undefined;
  const waiting: { action: Action; time: number }[] = [];
  const listeners = new Set<() => void>();
  let writing = Promise.resolve();
  let scheduled = false;

  function notify() {
    for (const listener of listeners) listener();
  }

  function save(preference = false) {
    if (!storage || scheduled || (audience && !preference)) return;
    scheduled = true;
    writing = writing.then(async () => {
      scheduled = false;
      const optingOut = explicit === false;
      try {
        if (optingOut) await storage.setItem(key, "disabled");
        else if (!audience) await storage.setItem(key, JSON.stringify(state));
        else if (state.optIn) await storage.setItem(key, "audience");
        else if (storage.removeItem) await storage.removeItem(key);
        else await storage.setItem(key, "");
      } catch {
        onIssue?.("storage");
        if (optingOut && options.enabled === false && storage.removeItem)
          await storage.removeItem(key).catch(() => onIssue?.("storage"));
      }
    });
  }

  function enqueue(action: Action, time: number) {
    if (!initialized) {
      if (waiting.length < queueLimit) waiting.push({ action, time });
      else onIssue?.("overflow");
      return;
    }
    if (!transport || !device) return;
    if (prune(state, Date.now()) >= queueLimit) {
      onIssue?.("overflow");
      return;
    }
    const day = dayOf(time);
    let id: string;
    try {
      if (state.visitor?.day !== day) state.visitor = { day, id: randomId(randomUUID).replaceAll("-", "") };
      id = eventId(time, randomId(randomUUID));
    } catch {
      onIssue?.("random");
      return;
    }
    if (!audience && storage && (!state.installed || state.installed > day)) {
      state.installed = day;
      state.source = source;
    }
    let batch = state.batches.at(-1);
    const visitor = state.visitor.id;
    if (!batch || batch.app.visitor !== visitor || batch.app.version !== version ||
      batch.events.length >= batchSize || (state.batches.length === 1 && transport.sending())) {
      const app: App = { platform: device.platform, bundleId, version, visitor };
      if (audience) app.mode = "audience";
      else {
        const { osVersion } = device;
        app.installed = state.installed;
        if (versionPattern.test(osVersion)) app.osVersion = osVersion;
        app.source = storage ? state.source : source;
      }
      batch = { app, events: [] };
      state.batches.push(batch);
    }
    batch.events.push({ ...action, id });
    save();
    transport.schedule();
  }

  function accepting() {
    return configured && !disposed && (initialized ? !!transport : explicit ?? options.enabled !== false);
  }

  function screen(name: string | null) {
    if (!device || !accepting()) return;
    page = name === null ? undefined : screenPath(name);
    if (!page) {
      lastPage = undefined;
      if (name !== null) onIssue?.("screen");
      return;
    }
    if (initialized && !foreground) return;
    const time = Date.now();
    const day = dayOf(time);
    if (page === lastPage && day === lastDay) return;
    const action: Action = { kind: "page", page };
    if (!audience) {
      const { width, height } = device.dimensions();
      action.screen = screenSize(width, height);
    }
    lastPage = page;
    lastDay = day;
    enqueue(action, time);
  }

  function named(kind: "event" | "error", name: string, details?: EventOptions) {
    if (audience || !accepting() || (initialized && !foreground)) return;
    if (typeof name !== "string" || !namePattern.test(name) ||
      (details !== undefined && !validRevenue(details?.revenueMinor, details?.currency))) {
      onIssue?.("event");
      return;
    }
    const action: Action = { kind, name, page: page ?? "/" };
    if (action.kind === "event" && details) {
      action.revenueMinor = details.revenueMinor;
      action.currency = details.currency;
    }
    enqueue(action, Date.now());
  }

  function changeState(active: boolean) {
    if (foreground === active || disposed || !transport) return;
    foreground = active;
    if (active && page) {
      if (Date.now() - lastActive >= sessionTimeout) lastPage = undefined;
      screen(page);
    }
    if (!active) lastActive = Date.now();
    transport.setForeground(active);
  }

  function start() {
    if (!device || disposed || transport) return;
    foreground = device.foreground();
    transport = delivery(endpoint, appId, state, foreground, save, (status) => onIssue?.("delivery", status));
    unobserve = device.observe(changeState);
    if (!audience && options.captureFatalErrors) {
      removeFatal = device.onFatal((code) => {
        named("error", code);
        void transport?.flush();
      });
    }
    if (foreground) {
      for (const entry of waiting) enqueue(entry.action, entry.time);
      transport.schedule();
    } else {
      lastPage = undefined;
      lastActive = Date.now();
    }
  }

  function stop() {
    transport?.close();
    transport = undefined;
    unobserve?.();
    unobserve = undefined;
    removeFatal?.();
    removeFatal = undefined;
    lastPage = page = undefined;
    waiting.length = 0;
  }

  async function initialize() {
    if (!device || !configured) return;
    let stored: string | null = null;
    let restored = false;
    if (storage) {
      try {
        stored = await storage.getItem(key);
        if (disposed || initialized) return;
        if (stored === "audience") {
          if (audience) state.optIn = true;
        } else if (stored && stored !== "disabled") {
          state = restore(stored, device.platform, bundleId, Date.now(), audience);
          restored = true;
        }
      } catch {
        stored = "disabled";
        onIssue?.("storage");
      }
    }
    if (disposed || initialized) return;
    initialized = true;
    const allowed = explicit ?? (stored !== "disabled" && (state.optIn || options.enabled !== false));
    if (allowed) {
      if (explicit) state.optIn = true;
      start();
    } else {
      stop();
      state = { batches: [] };
    }
    if (explicit || (restored && (allowed || audience))) save(true);
    waiting.length = 0;
    notify();
  }

  const ready = initialize();

  async function setEnabled(value: boolean) {
    if (disposed || !configured) return;
    explicit = value === true;
    if (!explicit) {
      initialized = true;
      stop();
      state = { batches: [] };
    }
    if (!initialized) {
      await ready;
    } else {
      if (explicit) {
        state.optIn = true;
        start();
      }
      save(true);
      notify();
    }
    await writing;
  }

  return {
    screen,
    event: (name, details) => named("event", name, details),
    error: (code) => named("error", code),
    getSnapshot: () => initialized && !disposed ? !!transport : undefined,
    subscribe(listener) {
      if (!disposed && configured) listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    isEnabled: async () => {
      await ready;
      return !!transport;
    },
    setEnabled,
    async flush() {
      await ready;
      await transport?.flush();
      await writing;
    },
    async dispose() {
      disposed = true;
      stop();
      notify();
      listeners.clear();
      await writing;
    },
  };
}
