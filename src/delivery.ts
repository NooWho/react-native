import { batchSize, prune, type Batch, type State } from "./protocol.js";

type Result = { retry: boolean; status: number; delay: number };

async function send(url: string, appId: string, { app, events }: Batch, request: AbortController): Promise<Result> {
  const timeout = setTimeout(() => request.abort(), 12_000);
  try {
    const response = await fetch(url, {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version: 1, site: appId, app, events }),
      signal: request.signal,
    });
    const status = response.status;
    let retry = status === 408 || status === 429 || status >= 500;
    if (status === 429 && response.headers.get("content-type")?.includes("application/json")) {
      const refusal = await response.json() as { error?: string } | null;
      retry = refusal?.error !== "event_quota" && refusal?.error !== "visitor_daily_limit";
    }
    const seconds = Number(response.headers.get("retry-after"));
    const delay = seconds > 0 && Number.isFinite(seconds) ? Math.min(seconds, 3600) * 1000 : 0;
    return { retry, status, delay };
  } catch {
    return { retry: true, status: 0, delay: 0 };
  } finally {
    clearTimeout(timeout);
  }
}

export function delivery(
  endpoint: string,
  appId: string,
  state: State,
  active: boolean,
  save: () => void,
  onFailure: (status: number) => void,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;
  let inFlight: Promise<void> | undefined;
  let nextAttempt = 0;
  let backoff = 0;
  let closed = false;
  let foreground = active;

  function schedule() {
    if (closed || inFlight || !foreground || !state.batches.length) return;
    const full = state.batches[0].events.length === batchSize;
    if (timer !== undefined && !full) return;
    clearTimeout(timer);
    const delay = Math.max(0, nextAttempt - Date.now());
    timer = setTimeout(flush, delay || (full ? 0 : 2000));
  }

  async function drain() {
    while (!closed && state.batches.length && Date.now() >= nextAttempt) {
      prune(state, Date.now());
      const batch = state.batches[0];
      if (!batch) {
        save();
        break;
      }
      request = new AbortController();
      const result = await send(endpoint, appId, batch, request);
      request = undefined;
      if (closed) break;
      if (result.retry) {
        backoff = Math.min(300_000, backoff ? backoff * 2 : 2000);
        nextAttempt = Date.now() + Math.max(result.delay, backoff);
        onFailure(result.status);
        break;
      }
      backoff = 0;
      if (state.batches[0] === batch) state.batches.shift();
      save();
      if (result.status < 200 || result.status >= 300) onFailure(result.status);
    }
  }

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (closed) return Promise.resolve();
    inFlight ??= drain().finally(() => {
      inFlight = undefined;
      schedule();
    });
    return inFlight;
  }

  function setForeground(active: boolean) {
    if (foreground === active) return;
    foreground = active;
    void flush();
  }

  function close() {
    closed = true;
    clearTimeout(timer);
    request?.abort();
  }

  return { schedule, flush, setForeground, close, sending: () => !!request };
}
