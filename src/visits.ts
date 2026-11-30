/**
 * Visits: how many times something happened today, when it last did, the
 * average per day and whether today is unusual. A cat's litter box with a
 * motion sensor over it, the front door, the doorbell, the fridge.
 *
 * The source keeps, for the binary sensors and event entities it counts,
 * when each switched on (or fired) over the last COUNT_SPAN_MS: read from
 * Home Assistant's history when it connects, then kept up live. The long-
 * lived token stays in the source; the widget only reads those times. What
 * one "visit" is (triggers close together are one), the days it compares
 * with and the warning are the widget's: each tile can count its own way.
 *
 * The warning, kept simple enough to explain on the panel: with at least
 * MIN_DAYS whole days of history, today is unusual when its count so far is
 * more than two "spreads" away from what the last days had by this same
 * time of day. The spread is their standard deviation, never less than one
 * visit. Comparing by the time of day is what makes "fewer" fair at 9 am:
 * the day isn't over, so it is held against the last days' 9 am.
 */
import { defineWidget, filterPatterns, localize, matchFilter, t, type Box, type Filter, type Graphics, type Localized, type RenderContext } from '@kiosko/sdk';
import { alpha, drawLabel, drawMessage, drawTrend, frame, live } from './draw.ts';
import { demoHome, formatNumber, haDown, type Entity, type HaData } from './ha.ts';
import { drawEntityIcon } from './icons.ts';

const SOURCE = 'homeassistant/states';
const dataOf = (sources: Record<string, unknown>) => sources[SOURCE] as HaData | undefined;

const MIN = 60_000;
const DAY = 86_400_000;

/** How far back the source keeps the times: two weeks and today (Home Assistant itself keeps 10 days by default). */
export const COUNT_SPAN_MS = 15 * DAY;
/** Whole days of history needed before the widget judges a day. */
export const MIN_DAYS = 3;

/* ---------- what the source keeps ---------- */

/** One counted entity, plain (it crosses to each screen's thread by structured clone). */
export interface CountSeries {
  /** Since when the times are complete, epoch ms: the history's start, or when the entity first appeared. */
  since: number;
  /** When it switched on (binary sensors) or fired (events), epoch ms, oldest first. */
  at: number[];
  /** False until the history has been read (the live times alone are only since Kiosko connected). */
  ready: boolean;
}

export interface CountsData {
  spanMs: number;
  series: Record<string, CountSeries>;
}

/** What the source counts with no list of its own: motion, occupancy and presence sensors, and event entities. */
export const wantsCount = (e: Pick<Entity, 'domain' | 'deviceClass'>) =>
  e.domain === 'event' || (e.domain === 'binary_sensor' && ['motion', 'occupancy', 'presence'].includes(e.deviceClass ?? ''));

/** Whether the source counts `e`: listed by the user (any binary sensor or event entity), or, with no list, `wantsCount`. */
export function countable(e: Pick<Entity, 'id' | 'name' | 'domain' | 'deviceClass'>, filter: Filter | undefined): boolean {
  if (e.domain !== 'binary_sensor' && e.domain !== 'event') return false;
  return filterPatterns(filter).length ? matchFilter([e.id, e.name], filter) : wantsCount(e);
}

const NOT_KNOWN = new Set(['unavailable', 'unknown', '']);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/**
 * When an entity's history says it switched on (a binary sensor going from
 * off to on) or fired (an event entity: its state is when). The first row is
 * the state when the period starts, not a change. Unavailable in between is
 * not a change either: off → unavailable → on counts, on → unavailable → on
 * (Home Assistant restarting) doesn't.
 */
export function parseCounts(rows: unknown, domain: string, start: number): { since: number; at: number[]; last?: string } {
  const out: number[] = [];
  let since = start;
  let last: string | undefined;
  if (!Array.isArray(rows)) return { since, at: out };
  for (const [i, r] of (rows as Record<string, unknown>[]).entries()) {
    const s = String(r?.s ?? r?.state ?? '');
    const sec = num(r?.lc) ?? num(r?.lu);
    const at = sec !== undefined ? sec * 1000 : Date.parse(String(r?.last_changed ?? r?.last_updated ?? ''));
    if (!Number.isFinite(at)) continue;
    // An entity that appeared after the start: complete only from then on.
    if (i === 0) since = Math.max(start, at);
    if (domain === 'event') {
      const fired = Date.parse(s);
      if (Number.isFinite(fired) && fired >= start && fired !== out.at(-1)) out.push(fired);
      continue;
    }
    if (NOT_KNOWN.has(s)) continue;
    if (i > 0 && s === 'on' && last === 'off') out.push(at);
    last = s;
  }
  out.sort((a, b) => a - b);
  return { since, at: out, ...(last ? { last } : {}) };
}

/**
 * The times kept for the counted entities, inside the source; what it emits
 * is `data()`, plain, and the same arrays while they didn't change.
 */
export class Counter {
  readonly spanMs: number;
  private readonly series = new Map<string, { since: number; at: number[]; ready: boolean; domain: string; last?: string; fired?: number }>();
  private readonly copies = new Map<string, CountSeries>();
  private emitted: CountsData | undefined;

  constructor(spanMs = COUNT_SPAN_MS) {
    this.spanMs = spanMs;
  }

  has(id: string): boolean {
    return this.series.has(id);
  }

  get size(): number {
    return this.series.size;
  }

  get ids(): string[] {
    return [...this.series.keys()];
  }

  private touched(id: string): void {
    this.copies.delete(id);
    this.emitted = undefined;
  }

  /** Starts counting `e` from its state now (what it was is unknown until the history comes). */
  track(e: Pick<Entity, 'id' | 'domain' | 'state' | 'changedAt'>, now: number): void {
    if (this.series.has(e.id)) return;
    this.series.set(e.id, { since: now, at: [], ready: false, domain: e.domain, ...(NOT_KNOWN.has(e.state) ? {} : { last: e.state }), ...(e.domain === 'event' && Number.isFinite(Date.parse(e.state)) ? { fired: Date.parse(e.state) } : {}) });
    this.touched(e.id);
  }

  forget(id: string): void {
    if (!this.series.delete(id)) return;
    this.touched(id);
  }

  private trim(s: { at: number[] }, now: number): void {
    const oldest = now - this.spanMs;
    let cut = 0;
    while (cut < s.at.length && s.at[cut]! < oldest) cut++;
    if (cut) s.at.splice(0, cut);
  }

  /** A new state of `id`, live: counts it if it switched on (or fired). Returns whether it counted. */
  observe(id: string, state: string, at: number, now = at): boolean {
    const s = this.series.get(id);
    if (!s) return false;
    let counted = false;
    if (s.domain === 'event') {
      const fired = Date.parse(state);
      if (Number.isFinite(fired) && fired !== s.fired && (s.fired === undefined || fired > s.fired)) {
        // The state the entity had when tracking began is not an event of now.
        if (s.fired !== undefined || fired >= s.since) {
          s.at.push(fired);
          counted = true;
        }
        s.fired = fired;
      }
    } else if (!NOT_KNOWN.has(state)) {
      if (state === 'on' && s.last === 'off' && (!s.at.length || at > s.at.at(-1)!)) {
        s.at.push(at);
        counted = true;
      }
      s.last = state;
    }
    if (counted) {
      this.trim(s, now);
      this.touched(id);
    }
    return counted;
  }

  /** Replaces what is known of `id` with its history (see `parseCounts`), then the state it has now on top. */
  fill(id: string, rows: unknown, start: number, current: Pick<Entity, 'state' | 'changedAt'> | undefined, now: number): void {
    const s = this.series.get(id);
    if (!s) return;
    const h = parseCounts(rows, s.domain, start);
    s.since = h.since;
    s.at = h.at;
    s.ready = true;
    if (s.domain === 'event') {
      if (h.at.length) s.fired = h.at.at(-1);
    } else if (h.last) s.last = h.last;
    if (current) this.observe(id, current.state, current.changedAt, now);
    this.trim(s, now);
    this.touched(id);
  }

  /** The history couldn't be read: count from when tracking began. */
  failed(id: string): void {
    const s = this.series.get(id);
    if (!s || s.ready) return;
    s.ready = true;
    this.touched(id);
  }

  data(): CountsData {
    if (this.emitted) return this.emitted;
    const series: Record<string, CountSeries> = {};
    for (const [id, s] of this.series) {
      let copy = this.copies.get(id);
      if (!copy) this.copies.set(id, (copy = { since: s.since, at: [...s.at], ready: s.ready }));
      series[id] = copy;
    }
    return (this.emitted = { spanMs: this.spanMs, series });
  }
}

/* ---------- visits and days ---------- */

/**
 * The visits in a list of triggers: one starts at a trigger that comes more
 * than `gapMs` after the previous trigger, so a cat that stays a while and
 * sets the sensor off several times is one visit. Returns when each began.
 */
export function visitStarts(at: readonly number[], gapMs: number): number[] {
  const out: number[] = [];
  let prev = -Infinity;
  for (const x of at) {
    if (x - prev > gapMs || !out.length) out.push(x);
    prev = x;
  }
  return out;
}

/** One day of the strip. */
export interface VisitDay {
  /** Local midnight, epoch ms. */
  start: number;
  /** Visits that day (today: so far). */
  count: number;
  /** Visits that day before the time of day it is now. */
  byNow: number;
  /** Whether the whole day is in the history (today: whether all of it so far is). */
  known: boolean;
}

export type Verdict = 'more' | 'fewer' | 'usual' | 'learning';

export interface VisitStats {
  today: number;
  /** When the last visit began. */
  last?: number;
  /** The days compared with, oldest first (today not among them). */
  days: VisitDay[];
  todayDay: VisitDay;
  /** How many of `days` are whole in the history. */
  known: number;
  /** Visits per day over the known days. */
  average?: number;
  /** What the known days had by this time of day, on average… */
  usualByNow?: number;
  /** …and how far from it still counts as usual (two spreads). */
  margin?: number;
  verdict: Verdict;
  since: number;
}

/** Local midnight of the day `back` days before the one of `now` (0 = today), and the same time of day as `now` on it. */
function dayOf(now: number, back: number): { start: number; end: number; same: number } {
  const d = new Date(now);
  const y = d.getFullYear(), m = d.getMonth(), day = d.getDate() - back;
  return {
    start: new Date(y, m, day).getTime(),
    end: new Date(y, m, day + 1).getTime(),
    same: new Date(y, m, day, d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()).getTime(),
  };
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sd = (xs: number[]) => {
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
};

/** Today against the last `windowDays` days, visits merged by `gapMs` (see the module's comment for the rule). */
export function visitStats(series: Pick<CountSeries, 'since' | 'at'>, now: number, o: { windowDays: number; gapMs: number }): VisitStats {
  const starts = visitStarts(series.at.filter((x) => x <= now), o.gapMs);
  const count = (from: number, to: number) => {
    let n = 0;
    for (const x of starts) if (x >= from && x < to) n++;
    return n;
  };
  const days: VisitDay[] = [];
  for (let back = o.windowDays; back >= 1; back--) {
    const d = dayOf(now, back);
    days.push({ start: d.start, count: count(d.start, d.end), byNow: count(d.start, d.same), known: d.start >= series.since });
  }
  const t = dayOf(now, 0);
  const today = count(t.start, now + 1);
  const todayDay: VisitDay = { start: t.start, count: today, byNow: today, known: t.start >= series.since };
  const known = days.filter((d) => d.known);
  const average = known.length ? mean(known.map((d) => d.count)) : undefined;
  let verdict: Verdict = 'learning';
  let usualByNow: number | undefined;
  let margin: number | undefined;
  if (known.length) {
    const byNow = known.map((d) => d.byNow);
    usualByNow = mean(byNow);
    margin = 2 * Math.max(1, sd(byNow));
    if (known.length >= MIN_DAYS && todayDay.known) verdict = today > usualByNow + margin ? 'more' : today < usualByNow - margin ? 'fewer' : 'usual';
  }
  return {
    today, ...(starts.length ? { last: starts.at(-1)! } : {}), days, todayDay, known: known.length,
    ...(average !== undefined ? { average } : {}), ...(usualByNow !== undefined ? { usualByNow, margin: margin! } : {}),
    verdict, since: series.since,
  };
}

/* ---------- demo ---------- */

/**
 * A cat's week at the litter box, for the gallery: four or five visits a
 * day, mostly morning and evening, each a burst of two or three triggers a
 * few minutes apart (the way a motion sensor sees a cat), and a busier today.
 */
export function demoCounts(now: number, o: { busy?: boolean } = {}): CountsData {
  const at: number[] = [];
  // Hours of the visits, per day back (0 = today); fixed, so the gallery doesn't change between frames.
  const plan: number[][] = [
    o.busy === false ? [6.9, 13.2] : [1.1, 3.4, 6.2, 7.9, 9.6, 12.1, 13.4, 15.0, 16.8, 18.2, 19.5],
    [7.1, 12.6, 18.9, 22.4],
    [6.4, 9.8, 17.5, 21.9, 23.1],
    [7.6, 13.9, 19.2, 22.7],
    [5.9, 11.4, 18.1, 21.3],
    [6.8, 10.2, 15.7, 19.8, 23.4],
    [7.3, 12.9, 20.6],
    [6.1, 14.2, 18.4, 22.0],
  ];
  for (let back = plan.length - 1; back >= 0; back--) {
    const { start } = dayOf(now, back);
    for (const [i, h] of plan[back]!.entries()) {
      const v = start + h * 3_600_000;
      if (v > now) continue;
      // Each visit: two or three triggers a few minutes apart.
      for (let k = 0; k < 2 + (i % 2); k++) if (v + k * 4 * MIN <= now) at.push(v + k * 4 * MIN);
    }
  }
  return { spanMs: COUNT_SPAN_MS, series: { 'binary_sensor.litter_box_motion': { since: now - COUNT_SPAN_MS, at, ready: true } } };
}

/** The sample home, with the litter box's motion sensor and its week. */
function demoData(now: number, locale: string): HaData {
  const home = demoHome(now, locale);
  const counts = demoCounts(now);
  const last = counts.series['binary_sensor.litter_box_motion']!.at.at(-1) ?? now;
  const name = localize({ en: 'Litter box', es: 'Arenero', de: 'Katzenklo', 'zh-Hant': '貓砂盆', 'zh-Hans': '猫砂盆' }, locale);
  home.entities['binary_sensor.litter_box_motion'] = {
    id: 'binary_sensor.litter_box_motion', domain: 'binary_sensor', deviceClass: 'motion', state: 'off', changedAt: last + 5 * MIN,
    name,
  };
  return { ...home, counts };
}

/* ---------- the widget ---------- */

type Ctx = RenderContext<VisitsOptions, unknown>;

export interface VisitsOptions {
  entity: string;
  name: string;
  windowDays: number;
  gapMs: number;
  warn: boolean;
  showDays: boolean;
}

const TX = {
  today: { en: 'today', es: 'hoy', de: 'heute', 'zh-Hant': '今天', 'zh-Hans': '今天' },
  last: { en: 'last', es: 'última', de: 'zuletzt', 'zh-Hant': '上次', 'zh-Hans': '上次' },
  none: { en: 'none in {d} days', es: 'ninguna en {d} días', de: 'keine in {d} Tagen', 'zh-Hant': '{d} 天內沒有', 'zh-Hans': '{d} 天内没有' },
  average: { en: '{d}-day average', es: 'media {d} días', de: 'Schnitt {d} Tage', 'zh-Hant': '{d} 天平均', 'zh-Hans': '{d} 天平均' },
  perDay: { en: '{n}/day', es: '{n}/día', de: '{n}/Tag', 'zh-Hant': '每天 {n} 次', 'zh-Hans': '每天 {n} 次' },
  usual: { en: 'usual by now', es: 'lo normal a esta hora', de: 'üblich bis jetzt', 'zh-Hant': '平常此時', 'zh-Hans': '平常此时' },
  more: { en: 'More than usual', es: 'Más de lo normal', de: 'Mehr als üblich', 'zh-Hant': '比平常多', 'zh-Hans': '比平常多' },
  fewer: { en: 'Fewer than usual', es: 'Menos de lo normal', de: 'Weniger als üblich', 'zh-Hant': '比平常少', 'zh-Hans': '比平常少' },
  learning: { en: 'learning: {k} of {m} days', es: 'aprendiendo: {k} de {m} días', de: 'lernt: {k} von {m} Tagen', 'zh-Hant': '學習中：{k}/{m} 天', 'zh-Hans': '学习中：{k}/{m} 天' },
  since: { en: 'counting since', es: 'contando desde', de: 'zählt seit', 'zh-Hant': '開始計數於', 'zh-Hans': '开始计数于' },
  unavailable: { en: 'sensor unavailable', es: 'sensor no disponible', de: 'Sensor nicht verfügbar', 'zh-Hant': '感測器無法使用', 'zh-Hans': '传感器不可用' },
  reading: { en: 'Reading its history…', es: 'Leyendo su histórico…', de: 'Lese den Verlauf…', 'zh-Hant': '正在讀取歷史…', 'zh-Hans': '正在读取历史…' },
} satisfies Record<string, Localized>;

const fill = (s: string, v: Record<string, string | number>) => s.replace(/\{(\w)\}/g, (_, k: string) => String(v[k] ?? ''));

/** When, as a clock time, with the weekday when it isn't today. */
function when(ctx: Pick<Ctx, 'fmt' | 'now' | 'locale'>, at: number): string {
  const today = new Date(at).toDateString() === new Date(ctx.now).toDateString();
  return today ? ctx.fmt.time(at) : `${new Intl.DateTimeFormat(ctx.locale, { weekday: 'short' }).format(at)} ${ctx.fmt.time(at)}`;
}

/** The lines under the big number, in the order they are dropped from the bottom when there is no room. */
function lines(ctx: Ctx, st: VisitStats, e: Entity): { text: string; color: string; bold?: boolean; trend?: 'up' | 'down' }[] {
  const { t: tr, theme, locale, options } = ctx;
  const { colors } = theme;
  const out: { text: string; color: string; bold?: boolean; trend?: 'up' | 'down' }[] = [];
  if (e.state === 'unavailable') out.push({ text: tr(TX.unavailable), color: colors.warn, bold: true });
  if (options.warn && (st.verdict === 'more' || st.verdict === 'fewer')) out.push({ text: tr(TX[st.verdict]), color: colors.warn, bold: true, trend: st.verdict === 'more' ? 'up' : 'down' });
  out.push({ text: st.last !== undefined ? `${tr(TX.last)} ${ctx.fmt.ago(st.last)} · ${when(ctx, st.last)}` : st.known ? fill(tr(TX.none), { d: st.known + 1 }) : `${tr(TX.since)} ${when(ctx, st.since)}`, color: colors.ink });
  if (st.average !== undefined) out.push({ text: `${fill(tr(TX.average), { d: st.known })}: ${fill(tr(TX.perDay), { n: formatNumber(st.average, locale, 1) })}`, color: colors.inkDim });
  if (options.warn && st.verdict === 'learning') out.push({ text: fill(tr(TX.learning), { k: st.known, m: MIN_DAYS }), color: colors.inkDim });
  else if (options.warn && st.usualByNow !== undefined) out.push({ text: `${tr(TX.usual)}: ${formatNumber(st.usualByNow, locale, st.usualByNow < 10 ? 1 : 0)}`, color: colors.inkDim });
  return out;
}

export const visits = defineWidget({
  id: 'visits',
  name: { en: 'Visits', es: 'Visitas', de: 'Besuche', 'zh-Hant': '次數', 'zh-Hans': '次数' },
  description: {
    en: 'How many times something happened today, counted from a motion sensor or an event: the cat at the litter box, the front door, the doorbell. When it last did, the average per day and the last days as bars, and a warning when today is clearly more or fewer than usual for this time of day.',
    es: 'Cuántas veces ha pasado algo hoy, contado con un sensor de movimiento o un evento: el gato en el arenero, la puerta de casa, el timbre. Cuándo fue la última, la media por día y los últimos días en barras, y un aviso cuando hoy va claramente por encima o por debajo de lo normal a esta hora.',
    de: 'Wie oft heute etwas passiert ist, gezählt über einen Bewegungssensor oder ein Ereignis: die Katze am Katzenklo, die Haustür, die Klingel. Wann zuletzt, der Schnitt pro Tag und die letzten Tage als Balken, und eine Warnung, wenn heute deutlich mehr oder weniger ist als üblich um diese Uhrzeit.',
    'zh-Hant': '今天某件事發生了幾次，由動作感測器或事件計數：貓去貓砂盆、大門、門鈴。顯示上次發生的時間、每天平均和最近幾天的長條，今天明顯比平常此時多或少時會提出警告。',
    'zh-Hans': '今天某件事发生了几次，由运动传感器或事件计数：猫去猫砂盆、大门、门铃。显示上次发生的时间、每天平均和最近几天的柱状图，今天明显比平常此时多或少时会给出警告。',
  },
  icon: 'activity',
  category: 'info',
  tags: ['home assistant', 'smart home', 'motion', 'pets', 'counter'],
  size: { min: { w: 140, h: 90 }, preferred: { w: 320, h: 220 } },
  sources: [SOURCE],
  options: t.object({
    entity: t.string({
      choices: { source: SOURCE, list: 'countable' },
      placeholder: 'binary_sensor.litter_box_motion',
      label: { en: 'Entity', es: 'Entidad', de: 'Entität', 'zh-Hant': '實體', 'zh-Hans': '实体' },
      help: {
        en: 'A binary sensor (each time it turns on counts) or an event entity (each event). Motion sensors and events are counted by the source as they are; any other, add it to the source\'s «Entities counted».',
        es: 'Un sensor binario (cuenta cada vez que se enciende) o una entidad de evento (cada evento). Los sensores de movimiento y los eventos la fuente los cuenta ya; cualquier otro, añádelo a «Entidades que contar» de la fuente.',
        de: 'Ein Binärsensor (jedes Einschalten zählt) oder eine Ereignis-Entität (jedes Ereignis). Bewegungssensoren und Ereignisse zählt die Datenquelle von selbst; jeden anderen unter «Gezählte Entitäten» der Datenquelle eintragen.',
        'zh-Hant': '二元感測器（每次開啟算一次）或事件實體（每個事件）。動作感測器和事件資料來源會自動計數；其他的請加入資料來源的「要計數的實體」。',
        'zh-Hans': '二元传感器（每次开启算一次）或事件实体（每个事件）。运动传感器和事件数据源会自动计数；其他的请加入数据源的“要计数的实体”。',
      },
    }),
    name: t.string({ label: { en: 'Name', es: 'Nombre', de: 'Name', 'zh-Hant': '名稱', 'zh-Hans': '名称' }, help: { en: 'Empty = the name in Home Assistant.', es: 'Vacío = el nombre en Home Assistant.', de: 'Leer = der Name in Home Assistant.', 'zh-Hant': '留空 = 使用 Home Assistant 中的名稱。', 'zh-Hans': '留空 = 使用 Home Assistant 中的名称。' } }),
    windowDays: t.integer({
      default: 7, min: 2, max: 14, unit: 'd',
      label: { en: 'Days to compare with', es: 'Días con los que comparar', de: 'Vergleichstage', 'zh-Hant': '比較的天數', 'zh-Hans': '比较的天数' },
      help: { en: 'The average and what is usual come from these last whole days. Home Assistant keeps 10 days of history unless told otherwise (recorder: purge_keep_days).', es: 'La media y lo normal salen de estos últimos días completos. Home Assistant guarda 10 días de histórico salvo que se le diga otra cosa (recorder: purge_keep_days).', de: 'Schnitt und Übliches kommen aus diesen letzten vollen Tagen. Home Assistant speichert 10 Tage Verlauf, sofern nicht anders eingestellt (recorder: purge_keep_days).', 'zh-Hant': '平均和平常狀況取自最近這些完整的天數。除非另行設定，Home Assistant 保留 10 天歷史（recorder：purge_keep_days）。', 'zh-Hans': '平均和平常情况取自最近这些完整的天数。除非另行设置，Home Assistant 保留 10 天历史（recorder：purge_keep_days）。' },
    }),
    gapMs: t.duration({
      default: 10 * MIN, min: 0, max: 2 * 3_600_000,
      label: { en: 'One visit: triggers less than', es: 'Una visita: disparos a menos de', de: 'Ein Besuch: Auslösungen unter', 'zh-Hant': '同一次：間隔少於', 'zh-Hans': '同一次：间隔少于' },
      help: { en: 'Triggers closer together than this are one visit (a cat that stays a while sets the sensor off several times). 0 = every trigger counts.', es: 'Los disparos más juntos que esto son una sola visita (un gato que se queda un rato dispara el sensor varias veces). 0 = cuenta cada disparo.', de: 'Auslösungen, die näher beieinander liegen, sind ein Besuch (eine Katze, die eine Weile bleibt, löst den Sensor mehrmals aus). 0 = jede Auslösung zählt.', 'zh-Hant': '間隔比這更短的觸發算同一次（貓待一會兒會多次觸發感測器）。0 = 每次觸發都算。', 'zh-Hans': '间隔比这更短的触发算同一次（猫待一会儿会多次触发传感器）。0 = 每次触发都算。' },
    }),
    warn: t.boolean({
      default: true,
      label: { en: 'Warn when today is unusual', es: 'Avisar si hoy es raro', de: 'Warnen, wenn heute ungewöhnlich ist', 'zh-Hant': '今天異常時警告', 'zh-Hans': '今天异常时警告' },
      help: {
        en: 'In amber, once there are 3 whole days of history: today so far is more than two spreads (the standard deviation of the last days, at least 1) above or below what they had by this time of day. A change in a cat\'s litter-box visits is often the first sign it is ill.',
        es: 'En ámbar, cuando hay 3 días completos de histórico: lo que va de hoy está más de dos dispersiones (la desviación típica de los últimos días, al menos 1) por encima o por debajo de lo que llevaban ellos a esta hora. Un cambio en las visitas de un gato al arenero suele ser la primera señal de que está enfermo.',
        de: 'In Gelb, sobald es 3 volle Tage Verlauf gibt: heute bisher liegt mehr als zwei Streuungen (die Standardabweichung der letzten Tage, mindestens 1) über oder unter dem, was diese bis zu dieser Uhrzeit hatten. Eine Änderung der Katzenklo-Besuche ist oft das erste Zeichen, dass eine Katze krank ist.',
        'zh-Hant': '以琥珀色顯示，需有 3 天完整歷史：今天到目前為止比最近幾天同一時刻的平均高或低超過兩個離散度（最近幾天的標準差，至少 1）。貓去貓砂盆的次數改變，常是生病的第一個徵兆。',
        'zh-Hans': '以琥珀色显示，需有 3 天完整历史：今天到目前为止比最近几天同一时刻的平均高或低超过两个离散度（最近几天的标准差，至少 1）。猫去猫砂盆的次数改变，常是生病的第一个征兆。',
      },
    }),
    showDays: t.boolean({ default: true, label: { en: 'Show the last days as bars', es: 'Mostrar los últimos días en barras', de: 'Letzte Tage als Balken zeigen', 'zh-Hant': '以長條顯示最近幾天', 'zh-Hans': '以柱状图显示最近几天' } }),
  }),
  redraw: 'minute',
  // Home Assistant not there, or nothing (chosen, found or counted) to show.
  empty: ({ options, sources }) => {
    const d = dataOf(sources);
    return haDown(d) || (live(d) && (!options.entity || !d.entities[options.entity] || (!!d.counts && !d.counts.series[options.entity])));
  },
  render(g, ctx) {
    const { options, sources, t: tr } = ctx;
    const data = dataOf(sources);
    const box = frame(g, ctx.box, ctx, data);
    if (!box || !data) return;
    if (!options.entity) return drawMessage(g, box, ctx, tr({ en: 'Choose an entity', es: 'Elige una entidad', de: 'Entität wählen', 'zh-Hant': '選擇實體', 'zh-Hans': '选择实体' }), tr({ en: 'A motion sensor or an event entity, e.g. binary_sensor.litter_box_motion', es: 'Un sensor de movimiento o una entidad de evento, p. ej. binary_sensor.litter_box_motion', de: 'Ein Bewegungssensor oder eine Ereignis-Entität, z. B. binary_sensor.litter_box_motion', 'zh-Hant': '動作感測器或事件實體，例如 binary_sensor.litter_box_motion', 'zh-Hans': '运动传感器或事件实体，例如 binary_sensor.litter_box_motion' }));
    const e = data.entities[options.entity];
    if (!e) return drawMessage(g, box, ctx, tr({ en: 'Entity not found', es: 'Entidad no encontrada', de: 'Entität nicht gefunden', 'zh-Hant': '找不到實體', 'zh-Hans': '找不到实体' }), options.entity);
    const series = data.counts?.series[e.id];
    if (!series) {
      // An older source (no counts at all), or an entity it doesn't count.
      return drawMessage(g, box, ctx, tr({ en: 'Not counted', es: 'No se cuenta', de: 'Wird nicht gezählt', 'zh-Hant': '未計數', 'zh-Hans': '未计数' }), e.domain === 'binary_sensor' || e.domain === 'event'
        ? tr({ en: 'Add it to Settings → Data sources → Home Assistant → Entities counted', es: 'Añádela en Ajustes → Fuentes de datos → Home Assistant → Entidades que contar', de: 'Unter Einstellungen → Datenquellen → Home Assistant → Gezählte Entitäten eintragen', 'zh-Hant': '請在「設定 → 資料來源 → Home Assistant → 要計數的實體」中加入', 'zh-Hans': '请在“设置 → 数据源 → Home Assistant → 要计数的实体”中加入' })
        : tr({ en: 'Only binary sensors and event entities are counted', es: 'Solo se cuentan sensores binarios y entidades de evento', de: 'Gezählt werden nur Binärsensoren und Ereignis-Entitäten', 'zh-Hant': '只計數二元感測器和事件實體', 'zh-Hans': '只计数二元传感器和事件实体' }));
    }
    if (!series.ready) return drawMessage(g, box, ctx, tr(TX.reading));
    renderVisits(g, ctx, e, visitStats(series, ctx.now, options), box);
  },
  demo: ({ now, locale }) => ({ sources: { [SOURCE]: demoData(now, locale) }, options: { entity: 'binary_sensor.litter_box_motion' } }),
});

/** The size of the header's label, as the Entity card's. */
const headerSize = (box: Box) => Math.max(11, Math.min(18, Math.round(Math.min(box.h, box.w * 0.7) * 0.085)));

export function renderVisits(g: Graphics, ctx: Ctx, e: Entity, st: VisitStats, box: Box): void {
  const { options, theme, kit, t: tr } = ctx;
  const { colors, fonts } = theme;
  const loud = options.warn && (st.verdict === 'more' || st.verdict === 'fewer');
  const tone = loud ? colors.warn : colors.accent;
  const hs = headerSize(box);
  const wide = box.w >= box.h * 1.7 && box.w >= 340;
  const barsOn = options.showDays && (wide ? box.h >= 90 : box.h >= 150 && box.w >= 120);

  // The text column: the whole tile, or the left of a wide one with the bars at its right.
  const colW = wide && barsOn ? Math.round(Math.max(200, Math.min(box.w * 0.4, 440))) : box.w;
  const barsH = barsOn && !wide ? Math.round(box.h * 0.32) : 0;
  const col: Box = { x: box.x, y: box.y, w: colW, h: box.h - (barsH ? barsH + Math.max(8, hs * 0.6) : 0) };

  // Header: the entity's icon and the name.
  const icon = hs * 1.3;
  drawEntityIcon(g, e, col.x, col.y + Math.max(1, (hs * 1.25 - icon) / 2 - hs * 0.12), icon, loud ? tone : colors.inkDim);
  drawLabel(g, ctx, options.name || e.name, col.x + icon + hs * 0.5, col.y + hs * 0.95, hs, col.w - icon - hs * 0.5);
  const top = col.y + hs * 1.25 + hs * 0.4;

  // The lines under the number, as many as fit with the number at least ~2 lines tall.
  const ls = Math.max(11, Math.min(wide ? 22 : 19, Math.round(Math.min(col.h * 0.075, col.w * 0.075))));
  const lh = Math.round(ls * 1.45);
  const all = lines(ctx, st, e);
  const room = col.y + col.h - top;
  let shown = all.length;
  while (shown > 1 && room - shown * lh < Math.max(ls * 2.4, room * 0.36)) shown--;

  // The big number, as big as the rest leaves, and "today" beside it.
  const num = String(st.today);
  const todayO = { size: Math.max(10, Math.round(ls * 0.95)), family: fonts.sansBold, smallCaps: true, tracking: ls * 0.1, color: colors.inkDim };
  const todayW = kit.measureTracked(g, tr(TX.today), todayO);
  const bigO = (s: number) => ({ size: s, family: fonts.sansBold, tracking: -s * 0.03, color: loud ? tone : colors.ink });
  let size = Math.max(14, Math.min(wide ? 180 : 140, col.w * 0.55, (room - shown * lh - ls * 0.9) / 0.8));
  while (size > 14 && kit.measureTracked(g, num, bigO(size)) + todayW + size * 0.12 > col.w) size--;
  // The block (number and lines) a little below the header when there is room to spare.
  const block = size * 0.76 + ls * 0.9 + shown * lh;
  const base = top + Math.max(0, (room - block) * 0.4) + size * 0.76;
  const nw = kit.drawTracked(g, num, col.x - size * 0.03, base, bigO(size));
  kit.drawTracked(g, tr(TX.today), col.x + nw + size * 0.12, base, todayO);

  for (const [i, l] of all.slice(0, shown).entries()) {
    const y = base + ls * 0.9 + i * lh + ls;
    let x = col.x;
    if (l.trend) {
      drawTrend(g, x, y, ls * 0.8, l.trend === 'up', l.color);
      x += ls * 1.05;
    }
    const o = { size: ls, family: l.bold ? fonts.sansBold : fonts.sans, color: l.color };
    kit.drawTracked(g, kit.truncate(g, l.text, col.x + col.w - x, o), x, y, o);
  }

  if (!barsOn) return;
  const gap = wide ? Math.round(Math.max(16, box.w * 0.035)) : 0;
  const bars: Box = wide
    ? { x: box.x + colW + gap, y: box.y + hs * 0.4, w: box.w - colW - gap, h: box.h - hs * 0.4 }
    : { x: box.x, y: box.y + box.h - barsH, w: box.w, h: barsH };
  drawDays(g, ctx, st, bars, loud);
}

/** The last days and today as bars, the average as a dashed line and today's usual-by-now as a tick. */
function drawDays(g: Graphics, ctx: Ctx, st: VisitStats, b: Box, loud: boolean): void {
  const { theme, kit, locale } = ctx;
  const { colors, fonts } = theme;
  const all = [...st.days, st.todayDay];
  const n = all.length;
  const slot = b.w / n;
  const bw = Math.max(3, Math.min(slot * 0.62, 60));
  const label = Math.max(9, Math.min(16, Math.round(Math.min(slot * 0.55, b.h * 0.12))));
  const showLabels = b.h >= 60;
  const showCounts = slot >= label * 1.3 && b.h >= 70;
  const bottom = b.y + b.h - (showLabels ? label * 1.5 : 0);
  const top = b.y + (showCounts ? label * 1.4 : 2);
  const max = Math.max(1, ...all.map((d) => d.count), st.average ?? 0, (st.usualByNow ?? 0) + (st.margin ?? 0) * 0.5);
  const y = (v: number) => bottom - ((bottom - top) * v) / max;
  const wd = new Intl.DateTimeFormat(locale, { weekday: 'narrow' });

  // The floor.
  g.fillStyle = alpha(colors.inkFaint, 0.5);
  g.fillRect(b.x, Math.round(bottom), b.w, 1);

  // The average, dashed, over the days compared.
  if (st.average !== undefined) {
    const ya = Math.round(y(st.average)) + 0.5;
    g.save();
    g.strokeStyle = alpha(colors.ink, 0.55);
    g.lineWidth = 1;
    g.setLineDash([4, 4]);
    g.beginPath();
    g.moveTo(b.x, ya);
    g.lineTo(b.x + slot * (n - 1), ya);
    g.stroke();
    g.restore();
  }
  const tickY = st.usualByNow !== undefined && ctx.options.warn ? Math.round(y(st.usualByNow)) : Infinity;
  for (const [i, d] of all.entries()) {
    const isToday = i === n - 1;
    const cx = b.x + slot * (i + 0.5);
    const x = Math.round(cx - bw / 2);
    if (d.known || isToday) {
      const h = Math.max(d.count ? 2 : 0, bottom - y(d.count));
      g.fillStyle = isToday ? (loud ? colors.warn : colors.accent) : alpha(colors.inkDim, 0.55);
      g.beginPath();
      g.roundRect(x, bottom - h, bw, h, [Math.min(4, bw / 3), Math.min(4, bw / 3), 0, 0]);
      g.fill();
      if (showCounts) {
        // On a patch of the card's colour, so the average's line doesn't cross it.
        const o = { size: label, family: isToday ? fonts.sansBold : fonts.sans, color: isToday ? colors.ink : colors.inkDim, align: 'center' as const };
        const tw = kit.measureTracked(g, String(d.count), o);
        // Today's sits above the usual-by-now tick when that is higher than the bar.
        const lb = Math.max(top - label * 0.3, Math.min(bottom - h, isToday && tickY < Infinity ? tickY - 2 : Infinity) - label * 0.35);
        g.fillStyle = colors.surface;
        g.fillRect(cx - tw / 2 - 2, lb - label * 0.9, tw + 4, label * 1.05);
        kit.drawTracked(g, String(d.count), cx, lb, o);
      }
    } else {
      // Not in the history: a faint dash where the bar would be.
      g.fillStyle = alpha(colors.inkFaint, 0.6);
      g.fillRect(x, bottom - 2, bw, 2);
    }
    if (showLabels) kit.drawTracked(g, wd.format(d.start), cx, b.y + b.h - label * 0.25, { size: label, family: isToday ? fonts.sansBold : fonts.sans, color: isToday ? colors.ink : colors.inkFaint, align: 'center' });
  }

  // What is usual by now, as a tick across today's bar.
  if (st.usualByNow !== undefined && ctx.options.warn) {
    const cx = b.x + slot * (n - 0.5);
    g.fillStyle = colors.ink;
    g.fillRect(Math.round(cx - bw / 2 - 3), tickY - 1, Math.round(bw + 6), 2);
  }
}
