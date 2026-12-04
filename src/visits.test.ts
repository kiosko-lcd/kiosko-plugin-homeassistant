import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import * as kit from '@loksly/lcd-canvas-kit';
import { createBaseContext, DEFAULT_THEME, DEFAULT_WORKDAY, validate } from '@kiosko/sdk';
import { renderWidget } from '@kiosko/sdk/testing';
import { connect, LATE_MS, READ_RETRY_MS, type Timers, type WsLike } from './connection.ts';
import { countable, COUNT_SPAN_MS, Counter, demoCounts, parseCounts, visits, visitStarts, visitStats, wantsCount, type CountsData } from './visits.ts';
import { demoHome, type Entity, type HaData, type RawState } from './ha.ts';
import { states } from './index.ts';

const SOURCE = 'homeassistant/states';
const MIN = 60_000;
const H = 3_600_000;
/** A Monday evening, local time. */
const NOW = Date.parse('2026-11-30T19:45:00');
const at = (day: number, hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  const d = new Date(NOW);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - day, h, m).getTime();
};
const ID = 'binary_sensor.litter_box_motion';
const box: Entity = { id: ID, domain: 'binary_sensor', name: 'Litter box', state: 'off', deviceClass: 'motion', changedAt: NOW - 20 * MIN };

/** The sample home with the litter box and `counts`. */
const home = (counts?: CountsData, e: Entity = box): HaData => {
  const d = demoHome(NOW);
  d.entities[e.id] = e;
  if (counts) d.counts = counts;
  return d;
};
/** A week where each day had `perDay` visits at the given times, and today these. */
function week(times: string[], today: string[], o: { days?: number; since?: number } = {}): CountsData {
  const list: number[] = [];
  for (let back = o.days ?? 7; back >= 1; back--) for (const t of times) list.push(at(back, t));
  for (const t of today) list.push(at(0, t));
  return { spanMs: COUNT_SPAN_MS, series: { [ID]: { since: o.since ?? NOW - COUNT_SPAN_MS, at: list.filter((x) => x <= NOW), ready: true } } };
}

const opts = (o: Record<string, unknown> = {}) => validate(visits.options!, { entity: ID, ...o }).value;

/** Renders the widget and returns every text it drew, in order. */
function texts(d: HaData | undefined, o: Record<string, unknown> = {}, size = { w: 480, h: 320 }, locale = 'en', now = NOW): string[] {
  const out: string[] = [];
  const spy = { ...kit, drawTracked: (...a: Parameters<typeof kit.drawTracked>) => (out.push(a[1]), kit.drawTracked(...a)) };
  const canvas = createCanvas(size.w, size.h);
  visits.render(canvas.getContext('2d'), {
    ...createBaseContext({ now, locale, timeFormat: '24h' }), options: opts(o), data: undefined, sources: { [SOURCE]: d }, working: true,
    box: { x: 0, y: 0, w: size.w, h: size.h }, theme: DEFAULT_THEME, fonts: DEFAULT_THEME.fonts, kit: spy, canvas: { createCanvas, loadImage }, preview: false,
  } as never);
  return out;
}
const empty = (d: HaData | undefined, o: Record<string, unknown> = {}) =>
  visits.empty!({ options: opts(o), data: undefined, sources: { [SOURCE]: d }, now: NOW, working: true, workday: DEFAULT_WORKDAY } as never);

/* ---------- counting ---------- */

test('one visit: triggers closer than the gap are merged, chained; 0 counts every trigger', () => {
  const t = [0, 4 * MIN, 8 * MIN, 30 * MIN, 50 * MIN, 52 * MIN].map((x) => NOW + x);
  assert.deepEqual(visitStarts(t, 10 * MIN), [t[0], t[3], t[4]]);
  assert.equal(visitStarts(t, 0).length, 6);
  // 25 min of a trigger every 5 min is still one visit.
  assert.equal(visitStarts([0, 5, 10, 15, 20, 25].map((m) => NOW + m * MIN), 10 * MIN).length, 1);
  assert.deepEqual(visitStarts([], 10 * MIN), []);
});

test('history: off → on counts; the first row, on → on and a restart (on → unavailable → on) do not', () => {
  const s = (sec: number) => (NOW - 2 * H) / 1000 + sec;
  const rows = [
    { s: 'on', lu: s(0) }, // the state when the period starts: not a change
    { s: 'off', lu: s(60) },
    { s: 'on', lu: s(600) }, // counts
    { s: 'unavailable', lu: s(700) },
    { s: 'on', lu: s(720) }, // Home Assistant restarting: not a visit
    { s: 'off', lu: s(900) },
    { s: 'unavailable', lu: s(1000) },
    { s: 'on', lu: s(1100) }, // off → unavailable → on: counts
    { s: 'off', lu: s(1200), lc: s(1150) }, // lc is when the state changed
  ];
  const r = parseCounts(rows, 'binary_sensor', NOW - 3 * H);
  assert.deepEqual(r.at, [s(600) * 1000, s(1100) * 1000]);
  assert.equal(r.since, s(0) * 1000, 'complete from its first row, after the start');
  assert.equal(r.last, 'off');
  assert.equal(parseCounts([{ s: 'off', lu: (NOW - 20 * H) / 1000 }], 'binary_sensor', NOW - 15 * 24 * H).since, NOW - 20 * H, 'an entity that appeared yesterday');
  assert.deepEqual(parseCounts(undefined, 'binary_sensor', NOW).at, []);
});

test('history of an event entity: each new timestamp is one event; the one before the start is not', () => {
  const start = NOW - 24 * H;
  const iso = (ms: number) => new Date(ms).toISOString();
  const rows = [
    { s: iso(start - 5 * H), lu: start / 1000 },
    { s: iso(NOW - 3 * H), lu: (NOW - 3 * H) / 1000 },
    { s: 'unavailable', lu: (NOW - 2 * H) / 1000 },
    { s: iso(NOW - 3 * H), lu: (NOW - 2 * H + 1) / 1000 }, // the same event again, after a restart
    { s: iso(NOW - H), lu: (NOW - H) / 1000 },
  ];
  assert.deepEqual(parseCounts(rows, 'event', start).at, [NOW - 3 * H, NOW - H]);
});

test('what the source counts: motion, occupancy, presence and events; with a list, any binary sensor or event in it', () => {
  const e = (id: string, deviceClass?: string) => ({ id, name: id, domain: id.split('.')[0]!, ...(deviceClass ? { deviceClass } : {}) });
  assert.equal(wantsCount(e('binary_sensor.hall', 'motion')), true);
  assert.equal(wantsCount(e('event.doorbell_ding')), true);
  assert.equal(countable(e('binary_sensor.front_door', 'door'), []), false);
  assert.equal(countable(e('binary_sensor.front_door', 'door'), ['binary_sensor.front_door']), true);
  assert.equal(countable(e('binary_sensor.hall', 'motion'), ['binary_sensor.front_door']), false, 'a list replaces the defaults');
  assert.equal(countable(e('sensor.power'), ['*']), false, 'never a sensor');
});

test('the counter: live off → on, trimmed to its span, the same arrays while nothing changes', () => {
  const c = new Counter(2 * 24 * H);
  c.track(box, NOW - 3 * 24 * H);
  assert.equal(c.data().series[ID]!.ready, false);
  c.fill(ID, [{ s: 'off', lu: (NOW - 3 * 24 * H) / 1000 }, { s: 'on', lu: (NOW - 50 * H) / 1000 }, { s: 'off', lu: (NOW - 49 * H) / 1000 }, { s: 'on', lu: (NOW - 5 * H) / 1000 }, { s: 'off', lu: (NOW - 4 * H) / 1000 }], NOW - 3 * 24 * H, undefined, NOW);
  assert.deepEqual(c.data().series[ID]!.at, [NOW - 5 * H], 'the one older than two days is trimmed');
  const before = c.data();
  assert.equal(c.observe(ID, 'off', NOW), false);
  assert.equal(c.data(), before);
  assert.equal(c.observe(ID, 'on', NOW), true);
  assert.equal(c.observe(ID, 'on', NOW + MIN), false, 'on → on');
  assert.equal(c.observe(ID, 'unavailable', NOW + 2 * MIN), false);
  assert.equal(c.observe(ID, 'on', NOW + 3 * MIN), false, 'on → unavailable → on');
  assert.deepEqual(c.data().series[ID]!.at, [NOW - 5 * H, NOW]);
  assert.notEqual(c.data(), before);
  // Events: a new timestamp is an event; the one it had when tracking began is not.
  const ev: Entity = { id: 'event.ding', domain: 'event', name: 'Ding', state: new Date(NOW - H).toISOString(), changedAt: NOW - H };
  c.track(ev, NOW);
  assert.equal(c.observe('event.ding', ev.state, NOW), false);
  assert.equal(c.observe('event.ding', new Date(NOW + MIN).toISOString(), NOW + MIN), true);
});

/* ---------- today against the last days ---------- */

test('today, the last one, the average and the days', () => {
  const st = visitStats(week(['07:00', '12:00', '18:00', '22:00'], ['07:10', '07:14', '13:00']).series[ID]!, NOW, { windowDays: 7, gapMs: 10 * MIN });
  assert.equal(st.today, 2, '07:10 and 07:14 are one visit');
  assert.equal(st.last, at(0, '13:00'));
  assert.equal(st.days.length, 7);
  assert.deepEqual(st.days.map((d) => d.count), [4, 4, 4, 4, 4, 4, 4]);
  assert.equal(st.average, 4);
  assert.equal(st.usualByNow, 3, 'by 19:45 the other days had had three');
  assert.equal(st.verdict, 'usual');
});

test('unusual: more than two spreads from what is usual by this time of day', () => {
  const s = (today: string[], now = NOW) => visitStats(week(['07:00', '12:00', '18:00', '22:00'], today).series[ID]!, now, { windowDays: 7, gapMs: 10 * MIN });
  assert.equal(s(['01:00', '03:00', '05:00', '07:00', '09:00', '11:00']).verdict, 'more', '6 by now where 3 is usual (spread 1: more than 5)');
  assert.equal(s(['07:00', '12:00', '15:00', '17:00']).verdict, 'usual', '4 is within 3 ± 2');
  assert.equal(s([]).verdict, 'fewer', 'none by 19:45 where 3 is usual');
  // Early in the day: nothing yet at 06:00 is what is usual then, not "fewer".
  assert.equal(s([], at(0, '06:00')).verdict, 'usual');
  // At 08:00 one visit had usually been made: 0 is still within 1 ± 2.
  assert.equal(s([], at(0, '08:00')).verdict, 'usual');
});

test('a regular cat is judged by its own spread; an irregular one, more loosely', () => {
  const list: number[] = [];
  const counts = [2, 6, 3, 7, 4, 2, 6];
  for (const [i, n] of counts.entries()) for (let k = 0; k < n; k++) list.push(at(7 - i, `${String(6 + k * 2).padStart(2, '0')}:00`));
  const series = { since: NOW - COUNT_SPAN_MS, at: list };
  const end = at(0, '23:59');
  const st = visitStats({ ...series, at: [...list, ...[6, 8, 10, 12, 14, 16, 18].map((h) => at(0, `${String(h).padStart(2, '0')}:00`))] }, end, { windowDays: 7, gapMs: 10 * MIN });
  assert.equal(st.today, 7);
  assert.equal(st.verdict, 'usual', '7 when the days ranged 2 to 7');
});

test('learning: fewer than three whole days, and days before the history began do not count', () => {
  const since = at(2, '20:24');
  const c = week(['07:00', '19:00'], ['07:00'], { since });
  const st = visitStats(c.series[ID]!, NOW, { windowDays: 7, gapMs: 10 * MIN });
  assert.equal(st.known, 1, 'only yesterday is whole');
  assert.equal(st.average, 2);
  assert.equal(st.verdict, 'learning');
  assert.deepEqual(st.days.map((d) => d.known), [false, false, false, false, false, false, true]);
  // No data at all: counting since, today known.
  const none = visitStats({ since: at(0, '00:30'), at: [] }, NOW, { windowDays: 7, gapMs: 10 * MIN });
  assert.equal(none.today, 0);
  assert.equal(none.known, 0);
  assert.equal(none.average, undefined);
  assert.equal(none.last, undefined);
  assert.equal(none.verdict, 'learning');
});

/* ---------- the widget ---------- */

test('renders today, the last one, the average and what is usual by now', () => {
  const d = home(week(['07:00', '12:00', '18:00', '22:00'], ['07:10', '13:00']));
  const out = texts(d);
  assert.ok(out.includes('Litter box'));
  assert.ok(out.includes('2'));
  assert.ok(out.includes('today'));
  assert.ok(out.includes('last 6 h ago · 13:00'), out.join(' | '));
  assert.ok(out.includes('7-day average: 4.0/day'), out.join(' | '));
  assert.ok(out.includes('usual by now: 3.0'), out.join(' | '));
  assert.ok(!out.some((x) => /usual$/.test(x) && /than/.test(x)), 'no warning on a usual day');
  // The day strip: the weekdays (narrow) and the counts.
  assert.ok(out.filter((x) => x === '4').length >= 7);
});

test('the warning is shown, and can be turned off', () => {
  const d = home(week(['07:00', '12:00', '18:00', '22:00'], ['01:00', '03:00', '05:00', '07:00', '09:00', '11:00']));
  assert.ok(texts(d).includes('More than usual'));
  assert.ok(texts(d, {}, undefined, 'es').includes('Más de lo normal'));
  const off = texts(d, { warn: false });
  assert.ok(!off.includes('More than usual'));
  assert.ok(!off.some((x) => x.startsWith('usual by now')));
  assert.ok(texts(home(week(['07:00', '12:00', '18:00', '22:00'], []))).includes('Fewer than usual'));
});

test('no data yet: counting since when, and learning', () => {
  const d = home({ spanMs: COUNT_SPAN_MS, series: { [ID]: { since: at(1, '20:24'), at: [], ready: true } } });
  const out = texts(d, {}, undefined, 'es');
  assert.ok(out.includes('0'));
  assert.ok(out.includes('contando desde dom 20:24'), out.join(' | '));
  assert.ok(out.includes('aprendiendo: 0 de 3 días'), out.join(' | '));
  const waiting = home({ spanMs: COUNT_SPAN_MS, series: { [ID]: { since: NOW, at: [], ready: false } } });
  assert.deepEqual(texts(waiting), ['Reading its history…']);
});

test('fits 480×320, 172×320 and a wide 1000×440 tile, inside its box', () => {
  const d = home(week(['07:00', '12:00', '18:00', '22:00'], ['07:10', '13:00', '15:00']));
  for (const size of [{ w: 480, h: 320 }, { w: 172, h: 320 }, { w: 1000, h: 440 }, { w: 160, h: 90 }]) {
    const r = renderWidget(visits, { size, sources: { [SOURCE]: d }, options: { entity: ID }, now: NOW });
    assert.equal(r.error, undefined);
    assert.equal(r.outside, 0, `nothing outside at ${size.w}×${size.h}`);
    assert.ok(r.texts.includes('3'), `today at ${size.w}×${size.h}`);
    assert.ok(r.texts.some((x) => x.startsWith('last ')), `the last one at ${size.w}×${size.h}`);
  }
  // Narrow and wide both have room for the strip: 8 weekday letters.
  for (const size of [{ w: 172, h: 320 }, { w: 1000, h: 440 }]) {
    const out = texts(d, {}, size);
    assert.equal(out.filter((x) => /^[MTWFS]$/.test(x)).length, 8, `${size.w}×${size.h}: ${out.join(' | ')}`);
  }
  // Too small for it: no strip.
  assert.equal(texts(d, {}, { w: 300, h: 120 }).filter((x) => /^[MTWFS]$/.test(x)).length, 0);
  assert.equal(texts(d, { showDays: false }, { w: 480, h: 320 }).filter((x) => /^[MTWFS]$/.test(x)).length, 0);
});

test('empty: Home Assistant down, no entity, not found or not counted; messages say why', () => {
  const d = home(week(['07:00'], []));
  assert.equal(empty(d), false);
  assert.equal(empty({ state: 'connecting', entities: {} }), true);
  assert.equal(empty(d, { entity: '' }), true);
  assert.equal(empty(d, { entity: 'binary_sensor.nope' }), true);
  assert.equal(empty(d, { entity: 'binary_sensor.front_door' }), true, 'a door the source does not count');
  assert.deepEqual(texts(d, { entity: '' }).slice(0, 1), ['Choose an entity']);
  assert.deepEqual(texts(d, { entity: 'binary_sensor.nope' }), ['Entity not found', 'binary_sensor.nope']);
  assert.equal(texts(d, { entity: 'binary_sensor.front_door' })[0], 'Not counted');
  assert.equal(texts(d, { entity: 'sensor.house_power' })[1], 'Only binary sensors and event entities are counted');
  assert.deepEqual(texts({ state: 'unconfigured', entities: {} }).slice(0, 1), ['Home Assistant not set up']);
});

test('the demo: a week at the litter box and a busy today, and the choices put counted entities first', () => {
  const r = renderWidget(visits, { now: NOW });
  assert.equal(r.error, undefined);
  assert.ok(r.texts.includes('More than usual'), r.texts.join(' | '));
  const d = home(demoCounts(NOW));
  const list = states.choices!.countable!(d, { locale: 'en', t: (x) => String(x) });
  assert.equal(list[0]!.value, ID);
  assert.ok(list.every((c) => /^(binary_sensor|event)\./.test(c.value)));
});

/* ---------- the source ---------- */

/** Timers that only move when the test says so. */
function clock(t0: number): Timers & { advance: (ms: number) => void } {
  let now = t0;
  let seq = 0;
  const due = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimeout: (fn, ms) => (due.set(++seq, { at: now + ms, fn }), seq),
    clearTimeout: (h) => void due.delete(h as number),
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...due.entries()].filter(([, d]) => d.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        due.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = end;
    },
  };
}

test('the source reads two weeks of the counted entities, then counts live', async () => {
  const sent: Record<string, any>[] = [];
  let push: (m: unknown) => void = () => {};
  const raw: RawState = { entity_id: ID, state: 'off', attributes: { friendly_name: 'Litter box', device_class: 'motion' }, last_changed: new Date(NOW - H).toISOString() };
  const door: RawState = { entity_id: 'binary_sensor.front_door', state: 'off', attributes: { device_class: 'door' }, last_changed: new Date(NOW - H).toISOString() };
  const factory = (): WsLike => {
    const listeners: Record<string, ((ev?: any) => void)[]> = {};
    push = (m) => listeners.message?.forEach((fn) => fn({ data: JSON.stringify(m) }));
    queueMicrotask(() => push({ type: 'auth_required' }));
    return {
      send(data) {
        const m = JSON.parse(data);
        sent.push(m);
        if (m.type === 'auth') push({ type: 'auth_ok' });
        else if (m.type === 'get_states') push({ id: m.id, type: 'result', success: true, result: [raw, door] });
        else if (m.type === 'history/history_during_period') push({ id: m.id, type: 'result', success: true, result: { [ID]: [{ s: 'off', lu: (NOW - COUNT_SPAN_MS) / 1000 }, { s: 'on', lu: (NOW - 2 * H) / 1000 }, { s: 'off', lu: (NOW - H) / 1000 }] } });
        else if (m.type !== 'ping') push({ id: m.id, type: 'result', success: m.type !== 'energy/get_prefs', result: null });
      },
      close() {},
      addEventListener(type: string, fn: (ev?: any) => void) {
        (listeners[type] ??= []).push(fn);
      },
    };
  };
  const out: HaData[] = [];
  const c = clock(NOW);
  const stop = connect({ url: 'http://ha.local:8123', token: 'good', entities: [], history: [], maxHistory: 100 }, (d) => out.push(d), { ws: factory, timers: c });
  await new Promise((r) => setImmediate(r));
  const ask = sent.find((m) => m.type === 'history/history_during_period' && m.entity_ids.includes(ID))!;
  assert.deepEqual(ask.entity_ids, [ID], 'the door is not counted by default');
  assert.equal(ask.start_time, new Date(NOW - COUNT_SPAN_MS).toISOString());
  c.advance(1_000);
  assert.deepEqual(out.at(-1)!.counts!.series[ID], { since: NOW - COUNT_SPAN_MS, at: [NOW - 2 * H], ready: true });
  // A visit, live.
  const sub = sent.find((m) => m.type === 'subscribe_events')!;
  push({ id: sub.id, type: 'event', event: { data: { entity_id: ID, new_state: { ...raw, state: 'on', last_changed: new Date(NOW + MIN).toISOString() } } } });
  c.advance(1_000);
  assert.deepEqual(out.at(-1)!.counts!.series[ID]!.at, [NOW - 2 * H, NOW + MIN]);
  stop();
});

/**
 * A Home Assistant that is still starting, as right after the machine boots:
 * its states come without the litter box (its integration loads later) and
 * the history is refused («Unknown command») until `historyUp`.
 */
function starting() {
  const sent: Record<string, any>[] = [];
  const logs: string[] = [];
  let push: (m: unknown) => void = () => {};
  const raw: RawState = { entity_id: ID, state: 'off', attributes: { friendly_name: 'Litter box', device_class: 'motion' }, last_changed: new Date(NOW - H).toISOString() };
  const ha = { historyUp: false };
  const factory = (): WsLike => {
    const listeners: Record<string, ((ev?: any) => void)[]> = {};
    push = (m) => listeners.message?.forEach((fn) => fn({ data: JSON.stringify(m) }));
    queueMicrotask(() => push({ type: 'auth_required' }));
    return {
      send(data) {
        const m = JSON.parse(data);
        sent.push(m);
        if (m.type === 'auth') push({ type: 'auth_ok' });
        else if (m.type === 'get_states') push({ id: m.id, type: 'result', success: true, result: [] });
        else if (m.type === 'history/history_during_period') {
          if (!ha.historyUp) push({ id: m.id, type: 'result', success: false, error: { code: 'unknown_command', message: 'Unknown command.' } });
          else push({ id: m.id, type: 'result', success: true, result: { [ID]: [{ s: 'off', lu: (NOW - COUNT_SPAN_MS) / 1000 }, { s: 'on', lu: (NOW - 2 * H) / 1000 }, { s: 'off', lu: (NOW - H) / 1000 }] } });
        } else if (m.type === 'ping') push({ id: m.id, type: 'pong' });
        else push({ id: m.id, type: 'result', success: m.type !== 'energy/get_prefs', result: null });
      },
      close() {},
      addEventListener(type: string, fn: (ev?: any) => void) {
        (listeners[type] ??= []).push(fn);
      },
    };
  };
  const out: HaData[] = [];
  const c = clock(NOW);
  const stop = connect({ url: 'http://ha.local:8123', token: 'good', entities: [], history: [], maxHistory: 100 }, (d) => out.push(d), { ws: factory, timers: c, log: (m) => logs.push(m) });
  /** The litter box's integration has loaded: its state arrives as a change. */
  const appear = () => {
    const sub = sent.find((m) => m.type === 'subscribe_events')!;
    push({ id: sub.id, type: 'event', event: { data: { entity_id: ID, new_state: raw } } });
  };
  const asks = () => sent.filter((m) => m.type === 'history/history_during_period' && m.entity_ids.includes(ID));
  const series = () => out.at(-1)!.counts?.series[ID];
  return { ha, c, stop, appear, asks, series, logs };
}

test('an entity that appears after the states has its history read too (Home Assistant still starting)', async () => {
  const s = starting();
  s.ha.historyUp = true;
  await new Promise((r) => setImmediate(r));
  assert.equal(s.asks().length, 0);
  s.appear();
  s.c.advance(1_000);
  assert.equal(s.series()!.ready, false, 'reading its history');
  s.c.advance(LATE_MS);
  assert.equal(s.asks().length, 1);
  // Read LATE_MS after it appeared, over the counted span.
  assert.equal(s.asks()[0]!.start_time, new Date(NOW + LATE_MS - COUNT_SPAN_MS).toISOString());
  s.c.advance(1_000);
  assert.deepEqual(s.series(), { since: NOW + LATE_MS - COUNT_SPAN_MS, at: [NOW - 2 * H], ready: true });
  s.stop();
});

test('a refused read of the history is tried again; given up, it counts from when it appeared', async () => {
  const s = starting();
  await new Promise((r) => setImmediate(r));
  s.appear();
  s.c.advance(LATE_MS + 1_000);
  assert.equal(s.asks().length, 1);
  assert.equal(s.series()!.ready, false, 'still reading while it will be tried again');
  assert.match(s.logs.at(-1)!, /no history to count: Unknown command\.; trying again in 10 s/);
  // The history comes up before the second try.
  s.ha.historyUp = true;
  s.c.advance(READ_RETRY_MS[0]!);
  assert.equal(s.asks().length, 2);
  s.c.advance(1_000);
  assert.deepEqual(s.series(), { since: Date.parse(s.asks()[1]!.start_time), at: [NOW - 2 * H], ready: true });
  s.stop();

  // One that never comes up: every pause, then count from when it appeared.
  const t = starting();
  await new Promise((r) => setImmediate(r));
  t.appear();
  t.c.advance(LATE_MS + 1_000);
  for (const ms of READ_RETRY_MS) {
    assert.equal(t.series()!.ready, false);
    t.c.advance(ms);
  }
  t.c.advance(1_000);
  assert.equal(t.asks().length, READ_RETRY_MS.length + 1);
  assert.equal(t.series()!.ready, true);
  assert.equal(t.series()!.since, NOW);
  assert.doesNotMatch(t.logs.at(-1)!, /trying again/);
  t.stop();
});

test('with maxCounted 0 the source counts nothing and emits no counts', async () => {
  const out: HaData[] = [];
  const factory = (): WsLike => {
    const listeners: Record<string, ((ev?: any) => void)[]> = {};
    const push = (m: unknown) => listeners.message?.forEach((fn) => fn({ data: JSON.stringify(m) }));
    queueMicrotask(() => push({ type: 'auth_required' }));
    return {
      send(data) {
        const m = JSON.parse(data);
        if (m.type === 'auth') push({ type: 'auth_ok' });
        else if (m.type === 'get_states') push({ id: m.id, type: 'result', success: true, result: [{ entity_id: ID, state: 'off', attributes: { device_class: 'motion' } }] });
      },
      close() {},
      addEventListener(type: string, fn: (ev?: any) => void) {
        (listeners[type] ??= []).push(fn);
      },
    };
  };
  const stop = connect({ url: 'http://ha.local:8123', token: 'good', entities: [], history: [], maxHistory: 100, maxCounted: 0 }, (d) => out.push(d), { ws: factory, timers: clock(NOW) });
  await new Promise((r) => setImmediate(r));
  assert.equal(out.at(-1)!.state, 'ok');
  assert.equal(out.at(-1)!.counts, undefined);
  stop();
});
