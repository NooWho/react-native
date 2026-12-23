import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { client } from "../dist/client.js";
import { observeFatal } from "../dist/fatal.js";

const time = Date.parse("2026-03-20T14:00:00Z");
const hour = 3_600_000;

function memory() {
  const values = new Map();
  return {
    values,
    async getItem(key) { return values.get(key) ?? null; },
    async setItem(key, value) { values.set(key, value); },
    async removeItem(key) { values.delete(key); },
  };
}

function fixture(t, options = {}, platform = "android") {
  let active = true;
  const listeners = new Set();
  const issues = [];
  const calls = [];
  const responses = [];
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: time });
  t.mock.method(globalThis, "fetch", async (url, request) => {
    calls.push({ url, request, body: JSON.parse(request.body) });
    return responses.length ? responses.shift()(request) : new Response(null, { status: 202 });
  });
  const device = {
    platform,
    osVersion: "17.3",
    dimensions: () => ({ width: 390.4, height: 869.9 }),
    foreground: () => active,
    observe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onFatal: observeFatal,
  };
  function create(overrides) {
    const analytics = client({
      appId: "test-key",
      bundleId: "com.example.shop",
      version: "1.2.0",
      randomUUID,
      onIssue: (issue, status) => issues.push({ issue, status }),
      ...options,
      ...overrides,
    }, platform === "web" ? undefined : device);
    t.after(() => analytics.dispose());
    return analytics;
  }
  return {
    analytics: create(), create, calls, issues, responses, listeners, device,
    foreground(value) {
      active = value;
      for (const listener of listeners) listener(value);
    },
  };
}

test("sends a bounded native payload with route templates and amounts in minor units", async t => {
  const { analytics, calls } = fixture(t, { source: "spring" }, "ios");
  analytics.screen("(tabs)/products/[product-id]");
  analytics.screen("/products/:product_id");
  analytics.event("purchase", { revenueMinor: 2590, currency: "EUR", email: "private" });
  analytics.error("cart_unavailable");
  await analytics.flush();
  assert.equal(calls.length, 1);
  const { body, url, request } = calls[0];
  assert.equal(url, "https://collect.noowho.co/collect/app");
  assert.deepEqual(request.headers, { "Content-Type": "application/json" });
  assert.equal(request.method, "POST");
  assert.equal(request.credentials, "omit");
  assert.equal(request.redirect, "error");
  assert.match(body.app.visitor, /^[a-f0-9]{32}$/);
  assert.deepEqual(body.app, {
    platform: "ios", bundleId: "com.example.shop", version: "1.2.0", osVersion: "17.3",
    visitor: body.app.visitor, source: "spring",
  });
  assert.equal(body.version, 1);
  assert.equal(body.site, "test-key");
  const page = "/products/:product_id";
  assert.deepEqual(body.events.map(({ id, ...event }) => {
    assert.match(id, /^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
    assert.equal(Number.parseInt(id.replaceAll("-", "").slice(0, 12), 16), time);
    return event;
  }), [
    { kind: "page", page, screen: "390x870" },
    { kind: "event", page, name: "purchase", revenueMinor: 2590, currency: "EUR" },
    { kind: "error", page, name: "cart_unavailable" },
  ]);
});

test("rejects links, raw identifiers, invalid revenue and unstructured error data", async t => {
  const { analytics, calls, issues } = fixture(t);
  for (const route of [
    "https://example.com", "/cart?email=private", "x#token", "/user/42", "/user/" + randomUUID(),
    "/x/../home", "a".repeat(128), "hello world", "john@example.com", "x~y",
  ]) analytics.screen(route);
  analytics.event("purchase", { currency: "USD", revenueMinor: 0.1 });
  analytics.event("purchase", { currency: "USD", revenueMinor: 100_000_001 });
  analytics.event("purchase", { currency: "EUR" });
  analytics.error(new Error("failure"));
  analytics.error("Failure with an address");
  await analytics.flush();
  assert.equal(issues.length, 15);
  assert.equal(calls.length, 0);
});

test("audience sends only screen views and skips device details, attribution and error handlers", async t => {
  const storage = memory();
  const { analytics, calls, device, issues } = fixture(t, {
    mode: "audience", storage, source: "invalid source", captureFatalErrors: true,
  }, "ios");
  Object.defineProperty(device, "osVersion", { get: () => assert.fail("read OS version") });
  device.dimensions = () => assert.fail("read screen dimensions");
  device.onFatal = () => assert.fail("installed error handler");
  analytics.screen("(tabs)/shop/[item]");
  analytics.event("signup");
  assert.equal(await analytics.isEnabled(), true);
  analytics.event("purchase", { revenueMinor: 1200, currency: "USD" });
  analytics.error("checkout_failed");
  analytics.screen("shop/:item");
  await analytics.flush();
  assert.equal(calls.length, 1);
  const { app, events } = calls[0].body;
  assert.match(app.visitor, /^[a-f0-9]{32}$/);
  assert.deepEqual(app, {
    mode: "audience", platform: "ios", bundleId: "com.example.shop", version: "1.2.0", visitor: app.visitor,
  });
  assert.match(events[0].id, /^[a-f0-9]{8}-[a-f0-9]{4}-7/);
  assert.deepEqual(events, [{ kind: "page", page: "/shop/:item", id: events[0].id }]);
  assert.deepEqual(issues, []);
  assert.equal(storage.values.size, 0);
});

test("audience rotates in-memory visitors at UTC midnight and loses offline batches on restart", async t => {
  const storage = memory();
  const writes = t.mock.method(storage, "setItem");
  const { analytics, create, calls, responses } = fixture(t, { mode: "audience", storage });
  analytics.screen("Home");
  await analytics.flush();
  analytics.screen("News");
  await analytics.flush();
  assert.equal(calls[0].body.app.visitor, calls[1].body.app.visitor);
  t.mock.timers.setTime(time + 10 * hour);
  responses.push(() => { throw new Error("offline"); });
  analytics.screen("News");
  await analytics.flush();
  assert.notEqual(calls[1].body.app.visitor, calls[2].body.app.visitor);
  await analytics.dispose();
  const resumed = create();
  resumed.screen("Settings");
  await resumed.flush();
  assert.equal(calls.length, 4);
  assert.equal(calls[3].body.events[0].page, "/Settings");
  assert.notEqual(calls[2].body.app.visitor, calls[3].body.app.visitor);
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(storage.values.size, 0);
});

test("audience shares refusals with standard mode and stores only an explicit preference", async t => {
  const storage = memory();
  const { analytics, create, calls, listeners } = fixture(t, { storage });
  await analytics.setEnabled(false);
  await analytics.dispose();
  const audience = create({ mode: "audience" });
  audience.screen("Ignored");
  assert.equal(await audience.isEnabled(), false);
  assert.equal(listeners.size, 0);
  await audience.flush();
  assert.equal(calls.length, 0);
  await audience.setEnabled(true);
  audience.screen("Home");
  await audience.flush();
  assert.deepEqual([...storage.values.values()], ["audience"]);
  await audience.dispose();
  const resumed = create({ mode: "audience", enabled: false });
  assert.equal(await resumed.isEnabled(), true);
  await resumed.dispose();
  const standard = create({ mode: "standard", enabled: false });
  assert.equal(await standard.isEnabled(), false);
  await standard.dispose();
  const disabled = create({ mode: "audience" });
  await disabled.setEnabled(false);
  await disabled.dispose();
  assert.deepEqual([...storage.values.values()], ["disabled"]);
  assert.equal(await create().isEnabled(), false);
  assert.equal(calls.length, 1);
});

test("switching to audience keeps an explicit preference and removes standard batches and metadata", async t => {
  const storage = memory();
  const { analytics, create, calls } = fixture(t, { storage, enabled: false, source: "launch" });
  await analytics.setEnabled(true);
  analytics.screen("Checkout");
  analytics.event("purchase");
  analytics.error("network_error");
  await analytics.dispose();
  const saved = JSON.parse([...storage.values.values()][0]);
  assert.equal(saved.batches[0].events.length, 3);
  const audience = create({ mode: "audience" });
  assert.equal(await audience.isEnabled(), true);
  await audience.flush();
  assert.equal(calls.length, 0);
  assert.deepEqual([...storage.values.values()], ["audience"]);
  audience.screen("Home");
  await audience.flush();
  assert.notEqual(calls[0].body.app.visitor, saved.visitor.id);
  assert.equal(calls[0].body.events.length, 1);
  await audience.dispose();
  const next = create({ enabled: true });
  next.screen("Next");
  await next.flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.events[0].page, "/Next");
  assert.ok(!("mode" in calls[1].body.app));
});

test("audience clears automatic standard state without inventing consent", async t => {
  const storage = memory();
  const { analytics, create, calls } = fixture(t, { storage });
  analytics.screen("Pending");
  await analytics.isEnabled();
  await analytics.dispose();
  assert.equal(storage.values.size, 1);
  const audience = create({ mode: "audience", enabled: false });
  assert.equal(await audience.isEnabled(), false);
  await audience.flush();
  assert.equal(storage.values.size, 0);
  assert.equal(calls.length, 0);
});

test("audience fails closed when preferences cannot be read or a mode is misspelled", async t => {
  const storage = { ...memory(), async getItem() { throw new Error("storage offline"); } };
  const { analytics, create, calls, issues } = fixture(t, { storage, mode: "audience" });
  analytics.screen("Private");
  assert.equal(await analytics.isEnabled(), false);
  const invalid = create({ mode: "audiences" });
  assert.equal(await invalid.isEnabled(), false);
  await analytics.flush();
  assert.equal(calls.length, 0);
  assert.deepEqual(issues.map(issue => issue.issue), ["storage", "configuration"]);
});

test("opt-in is explicit, persistent and reversible", async t => {
  const storage = memory();
  const { analytics, calls, listeners, create } = fixture(t, { storage, enabled: false });
  analytics.screen("Private");
  assert.equal(await analytics.isEnabled(), false);
  assert.equal(storage.values.size, 0);
  assert.equal(listeners.size, 0);
  await analytics.setEnabled(true);
  analytics.screen("Home");
  await analytics.flush();
  assert.equal(calls[0].body.events.length, 1);
  const visitor = calls[0].body.app.visitor;
  await analytics.dispose();
  const restored = create();
  assert.equal(await restored.isEnabled(), true);
  assert.equal(listeners.size, 1);
  restored.screen("Forgotten");
  await restored.setEnabled(false);
  assert.equal(listeners.size, 0);
  assert.deepEqual([...storage.values.values()], ["disabled"]);
  restored.event("ignored");
  await restored.flush();
  await restored.dispose();
  const reset = create({ enabled: true });
  assert.equal(await reset.isEnabled(), false);
  await reset.setEnabled(true);
  reset.screen("Home");
  await reset.flush();
  assert.equal(calls.length, 2);
  assert.notEqual(calls[1].body.app.visitor, visitor);
});

test("default collection never grants consent to a later opt-in configuration", async t => {
  const { analytics, create, calls } = fixture(t, { storage: memory() });
  assert.equal(await analytics.isEnabled(), true);
  analytics.screen("Home");
  await analytics.dispose();
  const gated = create({ enabled: false });
  assert.equal(await gated.isEnabled(), false);
  await gated.setEnabled(true);
  await gated.flush();
  assert.equal(calls.length, 0);
});

test("the preference store only activates a screen after an explicit choice", async t => {
  const { analytics, calls } = fixture(t, { enabled: false, storage: memory() });
  assert.equal(analytics.getSnapshot(), undefined);
  const states = [];
  const unsubscribe = analytics.subscribe(() => {
    const enabled = analytics.getSnapshot();
    states.push(enabled);
    if (enabled) analytics.screen("Home");
  });
  await analytics.isEnabled();
  await analytics.setEnabled(true);
  analytics.screen("Home");
  await analytics.flush();
  await analytics.setEnabled(false);
  unsubscribe();
  await analytics.dispose();
  assert.deepEqual(states, [false, true, false]);
  assert.equal(analytics.getSnapshot(), undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.events.length, 1);
});

test("an unreadable preference blocks both pending and future measurements", async t => {
  const storage = { ...memory(), async getItem() { throw new Error("storage offline"); } };
  const { analytics, calls, issues } = fixture(t, { storage });
  analytics.screen("Private");
  assert.equal(await analytics.isEnabled(), false);
  analytics.screen("Private");
  await analytics.flush();
  assert.equal(calls.length, 0);
  assert.equal(storage.values.size, 0);
  assert.deepEqual(issues.map(issue => issue.issue), ["storage"]);
});

test("opting out during startup invalidates the pending restore", async t => {
  const loading = Promise.withResolvers();
  const storage = { ...memory(), getItem: () => loading.promise };
  const { analytics, calls, listeners } = fixture(t, { storage });
  analytics.screen("Before");
  await analytics.setEnabled(false);
  loading.resolve(JSON.stringify({ optIn: true, batches: [] }));
  assert.equal(await analytics.isEnabled(), false);
  await analytics.flush();
  assert.deepEqual([...storage.values.values()], ["disabled"]);
  assert.equal(listeners.size, 0);
  assert.equal(calls.length, 0);
});

test("in-flight cancellation never restores a disabled queue or loses a newer submission", async t => {
  const storage = memory();
  const { analytics, calls, responses } = fixture(t, { storage });
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  responses.push(() => {
    started.resolve();
    return response.promise;
  });
  analytics.screen("Store");
  const previous = analytics.flush();
  await started.promise;
  await analytics.setEnabled(false);
  assert.equal(calls[0].request.signal.aborted, true);
  await analytics.setEnabled(true);
  analytics.screen("Home");
  response.resolve(new Response(null, { status: 503 }));
  await previous;
  await analytics.flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.events[0].page, "/Home");
  assert.deepEqual(JSON.parse([...storage.values.values()][0]).batches, []);
});

test("splits UTC days, keeps daily visitors across restarts and retains the acquisition day", async t => {
  const { analytics, create, calls } = fixture(t, { storage: memory(), source: "launch" });
  analytics.screen("Home");
  await analytics.flush();
  await analytics.dispose();
  const next = create({ version: "2.0.0", source: "another" });
  await next.isEnabled();
  next.screen("Settings");
  t.mock.timers.setTime(time + 10 * hour);
  next.screen("Settings");
  await next.flush();
  assert.equal(calls.length, 3);
  assert.equal(calls[0].body.app.visitor, calls[1].body.app.visitor);
  assert.notEqual(calls[1].body.app.visitor, calls[2].body.app.visitor);
  assert.equal(calls[2].body.app.version, "2.0.0");
  assert.equal(calls[2].body.app.installed, "2026-03-20");
  assert.equal(calls[2].body.app.source, "launch");
});

test("replays offline data with original IDs and versions, discarding entries older than 48 hours", async t => {
  const { analytics, responses, calls, create } = fixture(t, { storage: memory() });
  responses.push(() => { throw new TypeError("offline"); });
  analytics.screen("Store");
  await analytics.flush();
  await analytics.dispose();
  const afterUpdate = create({ version: "1.2.1" });
  afterUpdate.screen("Cart");
  await afterUpdate.flush();
  assert.deepEqual(calls[0].body, calls[1].body);
  assert.equal(calls[2].body.app.version, "1.2.1");
  afterUpdate.screen("Expired");
  await afterUpdate.dispose();
  t.mock.timers.setTime(time + 49 * hour);
  const afterExpiry = create();
  await afterExpiry.flush();
  assert.equal(calls.length, 3);
});

test("respects Retry-After and discards permanent quota refusals", async t => {
  const { analytics, calls, responses, issues } = fixture(t);
  responses.push(
    () => new Response(null, { status: 429, headers: { "Retry-After": "45" } }),
    () => Response.json({ error: "event_quota" }, { status: 429 }),
  );
  analytics.screen("Home");
  await analytics.flush();
  t.mock.timers.setTime(time + 44_999);
  await analytics.flush();
  assert.equal(calls.length, 1);
  t.mock.timers.setTime(time + 45_000);
  await analytics.flush();
  await analytics.flush();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body, calls[1].body);
  assert.deepEqual(issues.map(issue => issue.status), [429, 429]);
});

test("caps the queue, serializes requests and preserves actions during transmission", async t => {
  const { analytics, responses, calls, issues } = fixture(t);
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  responses.push(() => {
    started.resolve();
    return pending.promise;
  });
  analytics.screen("Cart");
  const flush = analytics.flush();
  await started.promise;
  for (let i = 0; i < 201; i++) analytics.event("add_to_cart");
  const second = analytics.flush();
  assert.equal(calls.length, 1);
  pending.resolve(new Response(null, { status: 202 }));
  await Promise.all([flush, second]);
  assert.equal(issues.filter(issue => issue.issue === "overflow").length, 2);
  const events = calls.flatMap(call => call.body.events);
  assert.equal(new Set(events.map(event => event.id)).size, 200);
  assert.ok(calls.every(call => call.body.events.length <= 20 && call.request.body.length < 32768));
});

test("flushes on background and resumes once after 30 minutes", async t => {
  const { analytics, calls, foreground } = fixture(t);
  analytics.screen("Overview");
  foreground(false);
  assert.equal(calls.length, 1);
  analytics.event("hidden");
  await analytics.flush();
  foreground(true);
  await analytics.flush();
  assert.equal(calls.length, 1);
  foreground(false);
  t.mock.timers.setTime(time + hour);
  foreground(true);
  await analytics.flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.events[0].page, "/Overview");
  await analytics.dispose();
  analytics.screen("Ignored");
  await analytics.flush();
  assert.equal(calls.length, 2);
});

test("rejects insecure endpoints and remains idle on web", async t => {
  const { analytics, calls, issues, create } = fixture(t, { endpoint: "http://example.org/collect/app" });
  analytics.screen("Invalid");
  const web = client({ appId: "web", version: "1.0", bundleId: "com.example" });
  web.screen("Ignored");
  await web.setEnabled(true);
  assert.equal(await web.isEnabled(), false);
  await Promise.all([analytics.flush(), web.flush()]);
  assert.equal(calls.length, 0);
  assert.equal(issues[0].issue, "configuration");
  const local = create({ endpoint: "http://10.0.2.2:8790/collect/app" });
  local.screen("Local");
  await local.flush();
  assert.equal(calls[0].url, "http://10.0.2.2:8790/collect/app");
});

test("only forwards allowlisted fields from persisted state and fails closed on corruption", async t => {
  const storage = memory();
  const { analytics, create, calls, issues } = fixture(t, { storage });
  await analytics.isEnabled();
  analytics.screen("Home");
  await analytics.dispose();
  const [key, value] = [...storage.values][0];
  const state = JSON.parse(value);
  state.batches[0].app.contact = "private";
  state.batches[0].events[0].email = "private";
  storage.values.set(key, JSON.stringify(state));
  const resumed = create();
  await resumed.flush();
  await resumed.dispose();
  assert.equal(calls[0].request.body.includes("private"), false);
  storage.values.set(key, "{");
  const invalid = create();
  assert.equal(await invalid.isEnabled(), false);
  assert.equal(issues.at(-1).issue, "storage");
});

test("delegates fatal errors synchronously and never records exception content", async t => {
  const previous = globalThis.ErrorUtils;
  t.after(() => { globalThis.ErrorUtils = previous; });
  const original = t.mock.fn();
  let handler = original;
  globalThis.ErrorUtils = {
    getGlobalHandler: () => handler,
    setGlobalHandler: value => { handler = value; },
  };
  const { analytics, calls } = fixture(t, { enabled: false, captureFatalErrors: true });
  assert.equal(handler, original);
  await analytics.setEnabled(true);
  const error = new TypeError("private message");
  error.name = "private name";
  handler(error, false);
  assert.equal(calls.length, 0);
  handler(error, true);
  assert.equal(original.mock.callCount(), 2);
  assert.deepEqual(original.mock.calls[1].arguments, [error, true]);
  await analytics.flush();
  assert.equal(calls[0].request.body.includes("private"), false);
  assert.equal(calls[0].body.events[0].name, "js_fatal_type");
  await analytics.setEnabled(false);
  assert.equal(handler, original);
  await analytics.setEnabled(true);
  const installed = handler;
  const wrapper = (...args) => installed(...args);
  handler = wrapper;
  await analytics.dispose();
  assert.equal(handler, wrapper);
  handler(error, true);
  assert.equal(original.mock.callCount(), 3);
  assert.equal(calls.length, 1);
});
