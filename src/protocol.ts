export type PlatformName = "ios" | "android";

export interface EventOptions {
  revenueMinor: number;
  currency: string;
}

export interface App {
  mode?: "audience";
  platform: PlatformName;
  bundleId: string;
  version: string;
  visitor: string;
  installed?: string;
  osVersion?: string;
  source?: string;
}

export type Action = { page: string } & (
  | { kind: "page"; screen?: string }
  | { kind: "event"; name: string; revenueMinor?: number; currency?: string }
  | { kind: "error"; name: string }
);

export type Measurement = Action & { id: string };

export interface Batch {
  app: App;
  events: Measurement[];
}

export interface State {
  optIn?: true;
  installed?: string;
  source?: string;
  visitor?: { day: string; id: string };
  batches: Batch[];
}

export const batchSize = 20;
export const queueLimit = 200;
export const namePattern = /^[a-z][a-z0-9_.-]{0,63}$/i;
export const versionPattern = /^[a-z0-9][a-z0-9._+-]{0,39}$/i;
const routePattern = /^(?:\/(?:[a-z0-9_.-]+|:[a-z][a-z0-9_]*))+$/i;
const visitorPattern = /^[0-9a-f]{32}$/;
const eventPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const maxAge = 48 * 60 * 60 * 1000;

export function screenPath(name: string) {
  if (typeof name !== "string" || !name || name.length > 512 || /[?#@]/.test(name)) return;
  const path: string[] = [];
  for (const part of name.split("/")) {
    if (!part || /^\([a-z0-9_-]+\)$/i.test(part)) continue;
    if (part === "." || part === ".." || /^\d+$/.test(part) || /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(part)) return;
    const parameter = /^\[(?:\.\.\.)?([a-z][a-z0-9_-]*)\]$/i.exec(part);
    path.push(parameter ? ":" + parameter[1].replaceAll("-", "_") : part);
  }
  const route = "/" + path.join("/");
  if (route === "/" || (route.length <= 128 && routePattern.test(route))) return route;
}

export function validRevenue(amount: unknown, currency: unknown) {
  return typeof amount === "number" && Number.isSafeInteger(amount) && Math.abs(amount) <= 100_000_000 &&
    typeof currency === "string" && /^[A-Z]{3}$/.test(currency);
}

export function screenSize(width: number, height: number) {
  const x = Math.round(width);
  const y = Math.round(height);
  if (x > 0 && x <= 16384 && y > 0 && y <= 16384) return x + "x" + y;
}

export function dayOf(time: number) {
  return new Date(time).toISOString().slice(0, 10);
}

export function randomId(randomUUID: () => string) {
  const value = randomUUID();
  if (!uuidPattern.test(value)) throw new TypeError("randomUUID must produce a UUID v4");
  return value.toLowerCase();
}

export function eventId(time: number, random: string) {
  const hex = time.toString(16).padStart(12, "0");
  return hex.slice(0, 8) + "-" + hex.slice(8) + "-7" + random.slice(15);
}

function timestamp(id: string) {
  return Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
}

export function prune(state: State, now: number) {
  let count = 0;
  for (const batch of state.batches) {
    batch.events = batch.events.filter(({ id }) => {
      const time = timestamp(id);
      return time >= now - maxAge && time <= now + 300_000;
    });
    count += batch.events.length;
  }
  state.batches = state.batches.filter(({ events }) => events.length > 0);
  return count;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validDay(day: unknown, latest: string): day is string {
  return typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) && day <= latest &&
    Number.isFinite(Date.parse(day)) && dayOf(Date.parse(day)) === day;
}

function measurement(value: unknown): Measurement | undefined {
  if (!record(value)) return;
  const { id, kind, page, screen, name, revenueMinor, currency } = value;
  if (typeof id !== "string" || !eventPattern.test(id) || typeof page !== "string" || screenPath(page) !== page) return;
  if (kind === "page") {
    const [width, height] = typeof screen === "string" ? screen.split("x").map(Number) : [];
    return { id, page, kind, screen: screenSize(width, height) };
  }
  if (typeof name !== "string" || !namePattern.test(name)) return;
  if (kind === "error") return { id, page, kind, name };
  if (kind !== "event") return;
  if (currency === undefined && revenueMinor === undefined) return { id, page, kind, name };
  if (typeof revenueMinor === "number" && typeof currency === "string" && validRevenue(revenueMinor, currency))
    return { id, page, kind, name, revenueMinor, currency };
}

export function restore(saved: string, platform: PlatformName, bundleId: string, now: number, preferenceOnly: boolean): State {
  const data: unknown = JSON.parse(saved);
  if (!record(data) || !Array.isArray(data.batches) || data.batches.length > queueLimit)
    throw new TypeError("Invalid analytics queue");
  const state: State = { batches: [] };
  if (data.optIn === true) state.optIn = true;
  if (preferenceOnly) return state;
  const today = dayOf(now);
  if (validDay(data.installed, today)) state.installed = data.installed;
  if (typeof data.source === "string" && namePattern.test(data.source)) state.source = data.source;
  if (record(data.visitor) && data.visitor.day === today && typeof data.visitor.id === "string" &&
    visitorPattern.test(data.visitor.id)) state.visitor = { day: today, id: data.visitor.id };
  let remaining = queueLimit;
  for (const batch of data.batches) {
    if (!remaining) break;
    if (!record(batch) || !record(batch.app) || !Array.isArray(batch.events) || batch.events.length > batchSize) continue;
    const { app } = batch;
    const { version, visitor, osVersion, source } = app;
    if (app.platform !== platform || app.bundleId !== bundleId || typeof version !== "string" ||
      !versionPattern.test(version) || typeof visitor !== "string" || !visitorPattern.test(visitor)) continue;
    const events = batch.events.map(measurement).filter((event) => event !== undefined).slice(0, remaining);
    if (!events.length) continue;
    const day = dayOf(timestamp(events[0].id));
    if (events.some(({ id }) => dayOf(timestamp(id)) !== day)) continue;
    const metadata: App = { platform, bundleId, version, visitor };
    if (validDay(app.installed, day)) metadata.installed = app.installed;
    if (typeof osVersion === "string" && versionPattern.test(osVersion)) metadata.osVersion = osVersion;
    if (typeof source === "string" && namePattern.test(source)) metadata.source = source;
    state.batches.push({ app: metadata, events });
    remaining -= events.length;
  }
  prune(state, now);
  return state;
}
