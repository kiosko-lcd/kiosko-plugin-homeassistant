/**
 * The live connection to Home Assistant, over its WebSocket API:
 *
 *   auth → get_states (everything, once) → subscribe_events state_changed
 *        → history/history_during_period (the last day of the numeric sensors,
 *          and the counted entities' last two weeks)
 *
 * An entity that appears after the states came (an integration that loads
 * late, as right after Home Assistant starts, or one reloaded) has its
 * history read when it appears, and a read that fails (a Home Assistant
 * still starting answers «Unknown command») is tried again a few times.
 * After that every change arrives as it happens (a door opening shows at
 * once, with no polling), and a ping every 30 s notices a dead connection.
 * When it drops, the last states stay on the panel, marked offline, and it
 * reconnects with a growing pause (2 s … 1 min). A refused token waits
 * 5 min before trying again, so a wrong token doesn't flood Home
 * Assistant's log with failed logins (and trip its IP ban).
 */
import { compact, energyStats, energyToday, History, httpBase, type EnergyStats, type EnergyToday, parseHistory, wantsHistory, websocketUrl, type Entity, type HaData, type RawState } from './ha.ts';
import { matchFilter, type Filter } from '@kiosko/sdk';
import { countable, Counter } from './visits.ts';

/** What the connection needs of a WebSocket: the browser API, which Node ≥ 22 has built in. */
export interface WsLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: 'open' | 'close' | 'error', fn: () => void): void;
  addEventListener(type: 'message', fn: (ev: { data: unknown }) => void): void;
}

export type WsFactory = (url: string) => WsLike;

export interface ConnectionOptions {
  url: string;
  token: string;
  /** Entities kept at all (empty = every one). */
  entities: Filter;
  /** Numeric entities whose last day is kept, among those kept. */
  history: Filter;
  /** Most entities with a history. */
  maxHistory: number;
  /** Binary sensors and event entities whose switching on is counted (empty = motion sensors and events). */
  counted?: Filter;
  /** Most entities counted. Default 20; 0 = none. */
  maxCounted?: number;
}

/** A read of the history: the numeric sensors' last day, or the counted entities' span. */
interface Read {
  kind: 'history' | 'counts';
  /** Since when it was asked for, epoch ms. */
  start: number;
  ids: string[];
  /** How many times it failed before (see READ_RETRY_MS). */
  attempt: number;
}

export interface Timers {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (h: unknown) => void;
  now: () => number;
}

const realTimers: Timers = {
  setTimeout: (fn, ms) => {
    const h = setTimeout(fn, ms);
    h.unref?.();
    return h;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

const defaultWs: WsFactory = (url) => {
  const W = (globalThis as { WebSocket?: new (url: string) => WsLike }).WebSocket;
  if (!W) throw new Error('this Node has no WebSocket (Node 22 or newer is needed)');
  return new W(url);
};

export const PING_MS = 30_000;
/** Changes are gathered and handed on at most this often. */
export const FLUSH_MS = 1_000;
export const RETRY_MS = [2_000, 5_000, 10_000, 30_000, 60_000];
export const AUTH_RETRY_MS = 5 * 60_000;
/** How often today's energy is read again from the statistics (they are kept every 5 minutes). */
export const ENERGY_MS = 5 * 60_000;
/** The history of entities that appear after the states is read this long after the first of them, all together. */
export const LATE_MS = 2_000;
/** A failed read of the history is tried again after these pauses; then the counted entities count from when they appeared. */
export const READ_RETRY_MS = [10_000, 30_000, 60_000, 120_000, 300_000];

/**
 * Connects and keeps connected until `signal` aborts (or the returned
 * function is called), calling `emit` with a fresh snapshot after every
 * batch of changes.
 */
export function connect(o: ConnectionOptions, emit: (d: HaData) => void, deps: { ws?: WsFactory; timers?: Timers; signal?: AbortSignal; log?: (m: string) => void } = {}): () => void {
  const timers = deps.timers ?? realTimers;
  const log = deps.log ?? (() => {});
  const history = new History();
  const counter = new Counter();
  const maxCounted = o.maxCounted ?? 20;
  const entities = new Map<string, Entity>();
  let status: HaData['state'] = 'connecting';
  let error: string | undefined;
  let since: number | undefined;
  let version: string | undefined;

  if (!o.url.trim() || !o.token.trim()) {
    emit({ state: 'unconfigured', entities: {} });
    return () => {};
  }

  let stopped = false;
  let ws: WsLike | null = null;
  let attempt = 0;
  let nextId = 1;
  let ids = { states: 0, subscribe: 0, ping: 0, prefs: 0, energy: 0 };
  /** The reads of the history being answered, by request id. */
  const reads = new Map<number, Read>();
  /** Entities followed since the states came, whose history is still to be read. */
  const late = { history: new Set<string>(), counts: new Set<string>() };
  let lateTimer: unknown = null;
  const readTimers = new Set<unknown>();
  /** Whether this connection's states have come (what is followed after that is late). */
  let statesIn = false;
  let stats: EnergyStats | null = null;
  let energy: EnergyToday | undefined;
  let energyTimer: unknown = null;
  let awaitingPong = false;
  let retryTimer: unknown = null;
  let pingTimer: unknown = null;
  let flushTimer: unknown = null;

  const snapshot = (): HaData => ({
    state: status,
    ...(error ? { error } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(version ? { version } : {}),
    base: httpBase(o.url),
    ...(energy ? { energy } : {}),
    entities: Object.fromEntries(entities),
    history: history.data(),
    ...(counter.size ? { counts: counter.data() } : {}),
  });
  const flush = () => {
    flushTimer = null;
    if (!stopped) emit(snapshot());
  };
  /** Emits now (state changes) or within FLUSH_MS (entity changes, which come in bursts). */
  const changed = (now = false) => {
    if (stopped) return;
    if (now) {
      if (flushTimer) timers.clearTimeout(flushTimer);
      flush();
    } else if (!flushTimer) flushTimer = timers.setTimeout(flush, FLUSH_MS);
  };

  const send = (msg: Record<string, unknown>) => {
    try {
      ws?.send(JSON.stringify(msg));
    } catch (err) {
      log(`send failed: ${(err as Error).message}`);
    }
  };
  /** Sends a command; its id is recorded under `key` before sending, so an answer can never beat it. */
  const request = (msg: Record<string, unknown>, key?: keyof typeof ids) => {
    const id = nextId++;
    if (key) ids[key] = id;
    send({ id, ...msg });
  };

  const ping = () => {
    pingTimer = null;
    if (stopped || !ws) return;
    if (awaitingPong) {
      log('no answer to ping, reconnecting');
      drop('no answer from Home Assistant');
      return;
    }
    awaitingPong = true;
    request({ type: 'ping' }, 'ping');
    pingTimer = timers.setTimeout(ping, PING_MS);
  };

  const keep = (e: Entity) => matchFilter([e.id, e.name], o.entities);

  const put = (e: Entity) => {
    entities.set(e.id, e);
    if (!history.has(e.id) && history.size < o.maxHistory && wantsHistory(e) && matchFilter([e.id, e.name], o.history)) {
      history.track(e.id);
      if (statesIn) later('history', e.id);
    }
    if (!counter.has(e.id) && counter.size < maxCounted && countable(e, o.counted)) {
      counter.track(e, timers.now());
      if (statesIn) later('counts', e.id);
    }
  };

  /** Asks for the history of `ids`: the numeric sensors' last day, or the counted entities' longer span. */
  const read = (kind: Read['kind'], ids: string[], attempt = 0) => {
    if (!ids.length || !ws) return;
    const start = timers.now() - (kind === 'counts' ? counter.spanMs : history.spanMs);
    const id = nextId++;
    reads.set(id, { kind, start, ids, attempt });
    send({ id, type: 'history/history_during_period', start_time: new Date(start).toISOString(), entity_ids: ids, minimal_response: true, no_attributes: true, significant_changes_only: false });
  };
  /** `id` began to be followed after the states: its history is read with the others that appear about then. */
  const later = (kind: Read['kind'], id: string) => {
    late[kind].add(id);
    lateTimer ??= timers.setTimeout(readLate, LATE_MS);
  };
  const readLate = () => {
    lateTimer = null;
    for (const kind of ['history', 'counts'] as const) {
      const followed = kind === 'counts' ? counter : history;
      const ids = [...late[kind]].filter((id) => followed.has(id));
      late[kind].clear();
      read(kind, ids);
    }
  };
  /** A read was refused: try again later, on this same connection (a new one reads everything again). */
  const readFailed = (r: Read, why: string) => {
    const ms = READ_RETRY_MS[r.attempt];
    log(`no history${r.kind === 'counts' ? ' to count' : ''}: ${why}${ms !== undefined ? `; trying again in ${Math.round(ms / 1000)} s` : ''}`);
    if (ms === undefined) {
      // Given up: count from when each began to be followed.
      if (r.kind === 'counts') {
        for (const id of r.ids) counter.failed(id);
        changed();
      }
      return;
    }
    const w = ws;
    const h = timers.setTimeout(() => {
      readTimers.delete(h);
      if (ws !== w) return;
      const followed = r.kind === 'counts' ? counter : history;
      read(r.kind, r.ids.filter((id) => followed.has(id)), r.attempt + 1);
    }, ms);
    readTimers.add(h);
  };

  const onStates = (rows: RawState[]) => {
    entities.clear();
    for (const r of rows) {
      const e = compact(r);
      if (keep(e)) put(e);
    }
    for (const e of entities.values()) {
      if (!history.has(e.id)) continue;
      const n = Number(e.state);
      if (Number.isFinite(n)) history.add(e.id, e.changedAt, n, timers.now());
    }
    read('history', [...entities.keys()].filter((id) => history.has(id)));
    // The counted entities, over a longer span: a request of their own.
    for (const id of counter.ids) if (!entities.has(id)) counter.forget(id);
    read('counts', counter.ids);
    // Everything followed so far has just been asked for; what appears from now on is late.
    late.history.clear();
    late.counts.clear();
    statesIn = true;
  };

  const onCounts = (r: Read, result: Record<string, unknown> | undefined) => {
    const now = timers.now();
    for (const id of r.ids) {
      // No rows at all: nothing changed in the span (Home Assistant sends the state at its start), or it is too new.
      counter.fill(id, result?.[id] ?? [], r.start, entities.get(id), now);
    }
  };

  const onHistory = (result: Record<string, unknown>) => {
    const now = timers.now();
    for (const [id, rows] of Object.entries(result ?? {})) {
      if (!history.has(id)) continue;
      const samples = parseHistory(rows);
      // The live value may be newer than what the history API had.
      const e = entities.get(id);
      const n = e ? Number(e.state) : Number.NaN;
      if (e && Number.isFinite(n) && !samples.some((s) => s.at >= e.changedAt)) samples.push({ at: e.changedAt, value: n });
      history.fill(id, samples, now);
    }
  };

  const onEvent = (data: { entity_id?: string; new_state?: RawState | null }) => {
    const id = data?.entity_id;
    if (!id) return;
    if (!data.new_state) {
      entities.delete(id);
      history.forget(id);
      counter.forget(id);
      return;
    }
    const e = compact(data.new_state);
    if (!keep(e)) return;
    const prev = entities.get(id);
    put(e);
    if (history.has(id)) {
      const n = Number(e.state);
      if (Number.isFinite(n) && e.state.trim() !== '') history.add(id, Date.parse(data.new_state.last_updated ?? '') || timers.now(), n, timers.now());
    }
    if (counter.has(id) && counter.observe(id, e.state, e.changedAt || timers.now(), timers.now())) {
      changed();
      return;
    }
    // Attribute-only changes the widgets don't paint aren't worth a frame. A
    // camera's picture is: its token changes every few minutes, and the old one
    // stops opening it.
    if (prev && prev.state === e.state && prev.name === e.name && prev.current === e.current && prev.target === e.target && prev.action === e.action && prev.battery === e.battery && prev.picture === e.picture && prev.photo === e.photo && JSON.stringify(prev.media) === JSON.stringify(e.media)) return;
    changed();
  };

  const onMessage = (raw: unknown) => {
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : String(raw));
    } catch {
      return;
    }
    const batch = Array.isArray(msg) ? msg : [msg];
    for (const m of batch) handle(m);
  };

  const handle = (m: Record<string, any>) => {
    switch (m.type) {
      case 'auth_required':
        version = typeof m.ha_version === 'string' ? m.ha_version : version;
        send({ type: 'auth', access_token: o.token });
        return;
      case 'auth_ok':
        version = typeof m.ha_version === 'string' ? m.ha_version : version;
        attempt = 0;
        // Several messages per frame: far fewer round trips on a big install.
        request({ type: 'supported_features', features: { coalesce_messages: 1 } });
        request({ type: 'get_states' }, 'states');
        request({ type: 'subscribe_events', event_type: 'state_changed' }, 'subscribe');
        // The Energy dashboard, if set up: which statistics hold today's energy.
        request({ type: 'energy/get_prefs' }, 'prefs');
        pingTimer = timers.setTimeout(ping, PING_MS);
        return;
      case 'auth_invalid':
        status = 'error';
        error = `token refused${m.message ? `: ${m.message}` : ''}`;
        log(error);
        changed(true);
        close(AUTH_RETRY_MS);
        return;
      case 'pong':
        awaitingPong = false;
        return;
      case 'event':
        if (m.id === ids.subscribe) onEvent(m.event?.data);
        return;
      case 'result':
        if (m.id === ids.states) {
          if (!m.success) {
            status = 'error';
            error = m.error?.message ?? 'get_states failed';
            changed(true);
            return;
          }
          onStates(Array.isArray(m.result) ? m.result : []);
          status = 'ok';
          error = undefined;
          since = undefined;
          changed(true);
        } else if (reads.has(m.id)) {
          const r = reads.get(m.id)!;
          reads.delete(m.id);
          if (!m.success) return readFailed(r, m.error?.message ?? 'refused');
          if (r.kind === 'counts') onCounts(r, m.result);
          else onHistory(m.result);
          changed();
        } else if (m.id === ids.prefs) {
          // Not set up (an error), or set up with nothing to read: no energy, and no noise in the log.
          stats = m.success ? energyStats(m.result) : null;
          if (stats && [stats.gridIn, stats.gridOut, stats.solar, stats.batteryIn, stats.batteryOut].some((l) => l.length)) readEnergy();
          else stats = null;
        } else if (m.id === ids.energy) {
          if (m.success && stats) {
            energy = energyToday(stats, m.result, timers.now());
            changed();
          } else if (!m.success) log(`no energy statistics: ${m.error?.message ?? 'refused'}`);
        } else if (m.id === ids.subscribe && !m.success) {
          log(`subscribe failed: ${m.error?.message ?? 'refused'}`);
        }
        return;
    }
  };

  /** Today's energy, from midnight, every ENERGY_MS while connected. */
  const readEnergy = () => {
    energyTimer = null;
    if (stopped || !ws || !stats) return;
    const midnight = new Date(timers.now());
    midnight.setHours(0, 0, 0, 0);
    request({
      type: 'recorder/statistics_during_period',
      start_time: midnight.toISOString(),
      statistic_ids: [...new Set([...stats.gridIn, ...stats.gridOut, ...stats.solar, ...stats.batteryIn, ...stats.batteryOut])],
      period: 'day',
      types: ['change'],
      units: { energy: 'kWh' },
    }, 'energy');
    energyTimer = timers.setTimeout(readEnergy, ENERGY_MS);
  };

  const clearTimers = () => {
    if (pingTimer) timers.clearTimeout(pingTimer);
    if (retryTimer) timers.clearTimeout(retryTimer);
    if (energyTimer) timers.clearTimeout(energyTimer);
    if (lateTimer) timers.clearTimeout(lateTimer);
    for (const h of readTimers) timers.clearTimeout(h);
    readTimers.clear();
    pingTimer = retryTimer = energyTimer = lateTimer = null;
  };

  /** Closes the socket (if any) and tries again in `ms`. */
  const close = (ms: number) => {
    clearTimers();
    const w = ws;
    ws = null;
    try {
      w?.close();
    } catch {
      /* already closed */
    }
    if (!stopped) retryTimer = timers.setTimeout(open, ms);
  };

  /** The connection is gone: keep what we had, say since when, and try again. */
  const drop = (why: string) => {
    if (stopped) return;
    const wasUp = status === 'ok';
    if (status !== 'error') {
      status = entities.size ? 'offline' : 'error';
      error = why;
      since ??= timers.now();
    }
    if (wasUp || status === 'error') changed(true);
    const ms = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!;
    attempt++;
    close(ms);
  };

  const open = () => {
    retryTimer = null;
    if (stopped) return;
    awaitingPong = false;
    ids = { states: 0, subscribe: 0, ping: 0, prefs: 0, energy: 0 };
    reads.clear();
    late.history.clear();
    late.counts.clear();
    statesIn = false;
    nextId = 1;
    let w: WsLike;
    try {
      w = (deps.ws ?? defaultWs)(websocketUrl(o.url));
    } catch (err) {
      drop((err as Error).message);
      return;
    }
    ws = w;
    if (status === 'error' && error?.startsWith('token refused')) {
      status = entities.size ? 'offline' : 'connecting';
      error = undefined;
    }
    const mine = (fn: () => void) => () => ws === w && fn();
    w.addEventListener('message', (ev) => ws === w && onMessage(ev.data));
    w.addEventListener('error', mine(() => drop('cannot reach Home Assistant')));
    w.addEventListener('close', mine(() => drop('connection closed')));
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimers();
    if (flushTimer) timers.clearTimeout(flushTimer);
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
    ws = null;
  };
  deps.signal?.addEventListener('abort', stop, { once: true });

  emit(snapshot());
  open();
  return stop;
}
