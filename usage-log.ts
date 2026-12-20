/*! 用量日检：从执行日志统计每天的模型用量，并与宿主账本（只读）对账。
 *
 * 为什么存在：宿主的账本（usage_today / ledger_today）读的是会话记录里的
 * request_usage，而那份记录每轮对话只在收尾写一次——一轮里跑了十几次模型，
 * 只有最后一次的用量落进记忆。日志 logs/executions 记的是每一次请求。
 * 所以想看清钱花在哪，只能读日志；想跟账本对上，就把两个数摆在一起。
 *
 * 只读：本插件不改宿主的任何文件，只读日志、读自己的配置。
 * 读别的目录前要用户自己填路径——宿主没有公开「根目录」接口，也不该有。
 */
import type { Context } from "whalelife";
import { chartShell } from "./charts.ts";
import { readdir, readFile } from "node:fs/promises";
import { join, dirname, basename } from "node:path";
import { registerConsumption, sessionUsage } from "./consumption.ts";
import { VERIFIED } from "./prices.ts";

const DAY_MS = 86400000;

function dayCount(raw: unknown, fallback = 7) {
  const n = typeof raw === "string" || typeof raw === "number" ? Number(raw) : NaN;
  return Number.isNaN(n) ? fallback : Math.min(60, Math.max(1, Math.trunc(n)));
}

export type Price = { input?: number; output?: number; cached?: number };
export type Config = {
  /** 执行日志目录，例如 <宿主目录>\logs\executions；为空时工具直接报「没配」。 */
  logDir: string;
  timezone: string;
  /** 价目：{"provider|model": {input, output, cached}}，单位 美元/百万 token。 */
  price: Record<string, Price>;
};

const DEFAULTS: Config = { logDir: "", timezone: "Australia/Brisbane", price: {} };

type ModelUsage = {
  day: string;
  provider: string;
  /** 配置里的模型条目 id（如 mr-deepseek-v41-low），价目优先按它查。 */
  modelId: string;
  /** 真正发给接口的模型名（如 deepseek-v4.1-flash）。 */
  model: string;
  rounds: number;
  input: number;
  output: number;
  cached: number;
  /** 有价目才有；null 表示这一行算不出钱。 */
  cost: number | null;
};

// 一次汇总共用两个格式化器，避免为每行日志重复解析时区。
function clockFor(timeZone: string) {
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  });
  const hour = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" });
  return {
    dayOf: (instant: number) => day.format(instant),
    hourOf: (instant: number) => Number(hour.format(instant)) % 24 || 0,
  };
}

async function loadConfig(ctx: Context): Promise<Config> {
  let saved: Partial<Config> = {};
  try {
    const config = ctx.config;
    saved = typeof config.read === "function"
      ? await config.read<Config>("config.json") ?? {}
      : await (config as any)("config.json") ?? {};
  } catch { /* 未配置时沿用默认值 */ }
  return {
    logDir: typeof saved.logDir === "string" ? saved.logDir : DEFAULTS.logDir,
    timezone: typeof saved.timezone === "string" && saved.timezone ? saved.timezone : DEFAULTS.timezone,
    price: saved.price && typeof saved.price === "object" ? { ...saved.price } : {},
  };
}

/** 日志文件名以 YYYYMMDD 开头；只挑需要的那些，别把几 GB 全读一遍。 */
async function jsonlFiles(dir: string, since: string, scopeSession?: string, nested = false) {
  const out: string[] = [];
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    // 限定会话时只进入同名直属目录，不把祖先、文件名或链接当成会话。
    if (scopeSession !== undefined && !nested && (!entry.isDirectory() || entry.name !== scopeSession)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (scopeSession === undefined || !nested)
        for (const file of await jsonlFiles(full, since, scopeSession, true)) out.push(file);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const stamp = entry.name.slice(0, 8);
    if (!/^\d{8}$/.test(stamp) || stamp < since) continue;
    out.push(full);
  }
  return out;
}

type Totals = Pick<ModelUsage, "rounds" | "input" | "output" | "cached" | "cost">;
type Execution = Omit<Totals, "rounds"> & {
  session: string; file: string; startedAt: string; requests: number;
  /** 会话改名后的名字；memory/index.json 读不到或这条会话没改名时是 null，界面退回显示 id。 */
  sessionName: string | null;
};

/** 会话改名存在 <宿主目录>/memory/index.json 的 sessions[id].name；只读，读不到就当没名字。 */
async function sessionNames(logDir: string) {
  const names = new Map<string, string>();
  if (!logDir) return names;
  try {
    const raw = JSON.parse(await readFile(join(logDir, "..", "..", "memory", "index.json"), "utf8"));
    const sessions = raw?.sessions;
    if (!sessions || typeof sessions !== "object") return names;
    for (const [id, meta] of Object.entries<any>(sessions)) {
      const name = typeof meta?.name === "string" ? meta.name.trim() : "";
      if (name) names.set(id, name);
    }
  } catch { /* 没这个文件或 JSON 坏了：界面用 id 就够 */ }
  return names;
}

function emptyUsage(): Totals {
  return { rounds: 0, input: 0, output: 0, cached: 0, cost: null };
}

function addUsage(target: Totals, row: Totals) {
  target.rounds += row.rounds;
  target.input += row.input;
  target.output += row.output;
  target.cached += row.cached;
  if (row.cost !== null) target.cost = (target.cost ?? 0) + row.cost;
}

// 分组时保留原始样本，不能用各组平均值或中位数再求平均。仅将统计结果放进 JSON。
function samples() {
  return { totalMs: [] as number[], firstTextMs: [] as number[], reasoning: 0, reasoningN: 0, truncated: 0, pricedRounds: 0 };
}
type Bucket = ModelUsage & ReturnType<typeof samples>;

function measured(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}

function tokens(value: unknown) {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return measured(n) && Number.isInteger(n) ? n : 0;
}

function timing(values: number[]) {
  const n = values.length;
  if (!n) return { n, avg: null, p50: null };
  values.sort((a, b) => a - b);
  const mid = Math.floor(n / 2);
  const p50 = n % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
  return { n, avg: values.reduce((a, b) => a + b, 0) / n, p50 };
}

function aggregate(rows: Bucket[], prices: Config["price"]) {
  const total = emptyUsage();
  let reasoning = 0, reasoningN = 0, truncated = 0, pricedRounds = 0;
  let saved: number | null = null, reasoningCost: number | null = null;
  for (const row of rows) {
    addUsage(total, row);
    reasoning += row.reasoning;
    reasoningN += row.reasoningN;
    truncated += row.truncated;
    if (!row.rounds) continue;
    pricedRounds += row.pricedRounds;
    const p = priceFor(prices, row.provider, row.modelId, row.model);
    if (!p) continue;
    if (row.reasoningN && measured(p.output))
      reasoningCost = (reasoningCost ?? 0) + row.reasoning * p.output / 1e6;
    // 全价减实际价，直接取命中部分差额，避免大数相减造成精度损失。
    if (measured(p.input) && measured(p.cached))
      saved = (saved ?? 0) + row.cached * (p.input - p.cached) / 1e6;
  }
  const ms = timing(rows.flatMap(row => row.totalMs));
  const first = timing(rows.flatMap(row => row.firstTextMs));
  return {
    ...total, pricedRounds, saved, truncated, reasoning: reasoningN ? reasoning : null, reasoningN, reasoningCost,
    reasoningPct: reasoningN && total.output ? reasoning / total.output * 100 : null,
    totalMsN: ms.n, avgTotalMs: ms.avg, p50TotalMs: ms.p50,
    firstTextMsN: first.n, avgFirstTextMs: first.avg, p50FirstTextMs: first.p50,
  };
}

type Metrics = ReturnType<typeof aggregate>;
export type DayRow = ModelUsage & Metrics;

type SessionRow = {
  session: string; sessionName: string | null;
  executions: number; requests: number; input: number; output: number; cached: number; cost: number | null;
};

async function readExecution(
  file: string, price: Config["price"], clock: ReturnType<typeof clockFor>, wanted: Set<string>,
  hourDays: Set<string>, hourly: Map<string, { day: string; hour: number; row: ModelUsage }>,
) {
  const text = await readFile(file, "utf8");
  const rows = new Map<string, Bucket>();
  let provider = "?", modelId = "?", model = "?";
  let startedAt = "", inWindow = false, requests = 0, errorEvents = 0;
  for (const line of text.split("\n")) {
    let row: any;
    try { row = JSON.parse(line); } catch { continue; }
    if (typeof row?.ts !== "string") continue;
    const at = Date.parse(row.ts);
    if (!Number.isFinite(at)) continue;
    if (!startedAt) startedAt = String(row.ts);
    // 跨夜时窗口外的 context 仍决定后续请求的归属。
    if (row.kind === "context") {
      const data = row.data;
      if (typeof data?.provider === "string") provider = data.provider;
      const id = data?.model_id ?? data?.model;
      if (typeof id === "string") modelId = id;
      if (typeof data?.model === "string") model = data.model;
    }
    const day = clock.dayOf(at);
    const inRange = wanted.has(day);
    const inHour = hourDays.has(day);
    if (!inRange && !inHour) continue;
    if (inRange) {
      inWindow = true;
      if (row.kind === "error") errorEvents++;
    }
    if (row.kind !== "model_result") continue;
    const { usage, performance, finish_reason } = row.data ?? {};
    const input = tokens(usage?.prompt_tokens);
    const delta: Totals | null = usage && typeof usage === "object" && !Array.isArray(usage) ? {
      rounds: 1, input, output: tokens(usage.completion_tokens),
      cached: Math.min(input, tokens(usage.prompt_tokens_details?.cached_tokens)), cost: null,
    } : null;
    // 缺少本次实际用到的单价就不计这次费用，不影响同一组内可计价的请求。
    if (delta) delta.cost = costOf({ ...delta, day, provider, modelId, model }, price);
    if (inRange) {
      requests++;
      const key = JSON.stringify([day, provider, modelId, model]);
      let bucket = rows.get(key);
      if (!bucket) {
        bucket = { day, provider, modelId, model, ...emptyUsage(), ...samples() };
        rows.set(key, bucket);
      }
      if (finish_reason === "length") bucket.truncated++;
      if (measured(performance?.total_ms)) bucket.totalMs.push(performance.total_ms);
      if (measured(performance?.first_text_ms)) bucket.firstTextMs.push(performance.first_text_ms);
      // 保留旧 rounds 口径，仅统计有 usage 的请求。
      if (usage && delta) {
        const reasoning = usage.completion_tokens_details?.reasoning_tokens;
        if (measured(reasoning) && Number.isInteger(reasoning) &&
            measured(usage.completion_tokens) && Number.isInteger(usage.completion_tokens)) {
          bucket.reasoningN++;
          bucket.reasoning += Math.min(reasoning, usage.completion_tokens);
        }
        if (delta.cost !== null) bucket.pricedRounds++;
        addUsage(bucket, delta);
      }
    }
    // 钟点图固定看「今天 / 昨天」两天，与本次统计范围（wanted）无关。
    if (inHour && delta) {
      const hour = clock.hourOf(at);
      const hourKey = JSON.stringify([day, hour, provider, modelId, model]);
      let slot = hourly.get(hourKey);
      if (!slot) {
        slot = { day, hour, row: { day, provider, modelId, model, ...emptyUsage() } };
        hourly.set(hourKey, slot);
      }
      addUsage(slot.row, delta);
    }
  }
  const total = emptyUsage();
  for (const row of rows.values()) {
    settle(row, price);
    addUsage(total, row);
  }
  const execution: Execution | null = inWindow ? {
    session: basename(dirname(file)), file: basename(file), startedAt, requests,
    input: total.input, output: total.output, cached: total.cached, cost: total.cost,
    sessionName: null,
  } : null;
  return { rows, execution, errorEvents };
}

/** 将已计价的模型用量按钟点合并。 */
type HourPart = { name: string; rounds: number; input: number; output: number; cost: number | null };
type HourSlot = { hour: number; day: string; label: string; rounds: number; input: number; output: number; cost: number | null; parts: HourPart[] };

function mergeHours(
  hourly: Map<string, { day: string; hour: number; row: ModelUsage }>,
  price: Config["price"],
  today: string,
): HourSlot[] {
  // 固定显示「今天」的 00:00–24:00，24 格不多不少。
  // 之前的滚动窗口（now-23h → now）在凌晨看会一头雾水，也看不出今天到底是几点花的。
  // 现在左侧永远是 00:00，还没到的小时留空。
  const slots: HourSlot[] = [];
  const parts = new Map<string, HourPart>();
  const index = new Map<string, HourSlot>();
  for (let hour = 0; hour < 24; hour += 1) {
    const pad = String(hour).padStart(2, "0");
    const slot: HourSlot = { hour, day: today, label: `${pad}:00`, rounds: 0, input: 0, output: 0, cost: null, parts: [] };
    slots.push(slot);
    index.set(`${today}|${hour}`, slot);
  }
  for (const { day, hour, row } of hourly.values()) {
    const slot = index.get(`${day}|${hour}`);
    if (!slot) continue;
    settle(row, price);
    const cost = row.cost;
    slot.rounds += row.rounds;
    slot.input += row.input;
    slot.output += row.output;
    if (cost !== null) slot.cost = (slot.cost ?? 0) + cost;
    const name = row.modelId || row.model || row.provider || "?";
    const key = JSON.stringify([hour, name]);
    const part = parts.get(key);
    if (part) {
      part.rounds += row.rounds;
      part.input += row.input;
      part.output += row.output;
      if (cost !== null) part.cost = (part.cost ?? 0) + cost;
    } else {
      const item = { name, rounds: row.rounds, input: row.input, output: row.output, cost };
      parts.set(key, item);
      slot.parts.push(item);
    }
  }
  for (const slot of slots) slot.parts.sort((a, b) => b.input - a.input);
  return slots;
}

// 旧设置表单可存入数字字符串。非法缓存价不能退回普通输入价。
function rate(value: unknown) {
  const n = typeof value === "string" && value.trim() ? Number(value) : value;
  return measured(n) ? n : NaN;
}

function priceFor(price: Record<string, Price>, provider: string, modelId: string, model: string) {
  for (const key of [`${provider}|${modelId}`, `${provider}|${model}`, modelId, model]) {
    if (!Object.hasOwn(price, key) || price[key] == null) continue;
    const p = price[key];
    return { input: rate(p.input), output: rate(p.output), cached: rate(p.cached ?? p.input) };
  }
  return null;
}

function costOf(row: ModelUsage, price: Record<string, Price>) {
  const p = priceFor(price, row.provider, row.modelId, row.model);
  if (!p) return null;
  const cached = Math.min(row.cached, row.input);
  const fresh = row.input - cached;
  const amount = ((fresh ? fresh * p.input : 0) + (cached ? cached * p.cached : 0) +
    (row.output ? row.output * p.output : 0)) / 1e6;
  return Number.isFinite(amount) ? amount : null;
}

// 整组可计价时只做一次乘除，减少浮点累加误差。否则保留已定价请求的小计。
function settle(row: ModelUsage, price: Config["price"]) {
  if (row.rounds) row.cost = costOf(row, price) ?? row.cost;
}

export type Summary = Metrics & {
  from: string;
  to: string;
  days: number;
  files: number;
  skipped: number;
  executionsTotal: number;
  topExecutions: Execution[];
  /** 按会话汇总（所选范围），按参考金额降序，最多 10 个。 */
  topSessions: SessionRow[];
  errorEvents: number;
  byProvider: Array<Totals & { provider: string }>;
  byDay: Array<Metrics & { day: string; parts: HourPart[] }>;
  byModel: DayRow[];
  /** 跨天合并后的排行：同一个 provider|实际模型 只占一行，排名才有意义。 */
  byModelTotal: Array<DayRow & { days: number; label: string }>;
  byHour: Array<{ hour: number; rounds: number; input: number; output: number }>;
  /** 今天 00:00–24:00，固定 24 格，按钟点升序。 */
  byHour24: HourSlot[];
  /** 昨天 00:00–24:00，结构同 byHour24。 */
  byHour24Prev: HourSlot[];
};

function groupRows(rows: Bucket[], keyOf: (row: Bucket) => string) {
  const groups = new Map<string, Bucket[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()];
}

function modelRow(rows: Bucket[], price: Config["price"]): DayRow {
  const { day, provider, modelId, model } = rows[0];
  return { day, provider, modelId, model, ...aggregate(rows, price) };
}

function executionOrder(a: Execution, b: Execution) {
  if (a.cost === null && b.cost !== null) return 1;
  if (a.cost !== null && b.cost === null) return -1;
  return (b.cost ?? 0) - (a.cost ?? 0) || b.input - a.input;
}

export async function summarize(cfg: Config, days: number, now = Date.now(), scopeSession?: string, offset = 0): Promise<Summary> {
  if (!cfg.logDir) throw new Error("还没配日志目录：在插件页填「执行日志目录」（<宿主目录>\\logs\\executions）再试。");
  const clock = clockFor(cfg.timezone);
  // offset=1 表示「昨天那一段」：整段窗口往回收一天（days=1 + offset=1 就是只看昨天）。
  days = dayCount(days);
  offset = offset === 1 ? 1 : 0;
  // 只在日历日期上做加减。真实的本地日可能是 23 或 25 小时。
  const today = clock.dayOf(now);
  const calendar = Date.parse(today + "T00:00:00Z");
  const previous = (n: number) => new Date(calendar - n * DAY_MS).toISOString().slice(0, 10);
  const yesterday = previous(1);
  const wanted = new Set<string>();
  for (let i = 0; i < days; i++) wanted.add(previous(offset + i));
  // 昨日钟点图也要覆盖，给跨夜或 UTC 文件名前缀再留一天。
  const since = previous(Math.max(2, days + offset)).replace(/-/g, "");
  // 范围：给了 scopeSession 就只统计那条会话的执行目录——普通调用不得看全局。
  const files = await jsonlFiles(cfg.logDir, since, scopeSession);
  const buckets = new Map<string, Bucket>();
  const hourly = new Map<string, { day: string; hour: number; row: ModelUsage }>();
  const hourDays = new Set([today, yesterday]);
  const topExecutions: Execution[] = [];
  const sessionMap = new Map<string, SessionRow>();
  let skipped = 0, executionsTotal = 0, errorEvents = 0;
  for (const file of files) {
    let result;
    try { result = await readExecution(file, cfg.price, clock, wanted, hourDays, hourly); }
    catch { skipped++; continue; }
    if (!result.execution) continue;
    executionsTotal++;
    errorEvents += result.errorEvents;
    topExecutions.push(result.execution);
    topExecutions.sort(executionOrder);
    if (topExecutions.length > 10) topExecutions.pop();
    const ex = result.execution;
    let sess = sessionMap.get(ex.session);
    if (!sess) {
      sess = { session: ex.session, sessionName: null, executions: 0, requests: 0, input: 0, output: 0, cached: 0, cost: null };
      sessionMap.set(ex.session, sess);
    }
    sess.executions += 1;
    sess.requests += ex.requests;
    sess.input += ex.input;
    sess.output += ex.output;
    sess.cached += ex.cached;
    if (ex.cost !== null) sess.cost = (sess.cost ?? 0) + ex.cost;
    for (const [key, row] of result.rows) {
      const prev = buckets.get(key);
      if (!prev) { buckets.set(key, row); continue; }
      addUsage(prev, row);
      prev.pricedRounds += row.pricedRounds;
      prev.reasoning += row.reasoning;
      prev.reasoningN += row.reasoningN;
      prev.truncated += row.truncated;
      for (const ms of row.totalMs) prev.totalMs.push(ms);
      for (const ms of row.firstTextMs) prev.firstTextMs.push(ms);
    }
  }
  // 执行榜 / 会话榜里的会话换成改名后的名字；没有名字的留 null。
  const topSessions = [...sessionMap.values()].sort((a, b) => {
    if (a.cost === null && b.cost !== null) return 1;
    if (a.cost !== null && b.cost === null) return -1;
    return (b.cost ?? 0) - (a.cost ?? 0) || b.input - a.input;
  }).slice(0, 10);
  if (topExecutions.length || topSessions.length) {
    const names = await sessionNames(cfg.logDir);
    for (const execution of topExecutions) execution.sessionName = names.get(execution.session) ?? null;
    for (const row of topSessions) row.sessionName = names.get(row.session) ?? null;
  }
  const rows = [...buckets.values()];
  for (const row of rows) settle(row, cfg.price);
  // 同一配置可能在当天更换实际模型，明细与 CSV 保留各自的名字和价格。
  const byModel = rows.map(row => modelRow([row], cfg.price)).sort((a, b) => b.input - a.input);
  const label = (r: Bucket) => r.model && r.model !== "?" ? r.model : r.modelId;
  const byModelTotal = groupRows(rows, r => JSON.stringify([r.provider, label(r)]))
    .map(group => ({
      ...modelRow(group, cfg.price), label: label(group[0]), days: new Set(group.map(r => r.day)).size,
    })).sort((a, b) => b.input - a.input);
  const byDay = groupRows(rows, r => r.day).map(group => {
    const day = group[0].day;
    const parts = byModel.filter(r => r.day === day).map(r => ({
      name: r.modelId && r.modelId !== "?" ? r.modelId : (r.model || r.provider || "?"),
      rounds: r.rounds, input: r.input, output: r.output, cost: r.cost,
    }));
    return { day, ...aggregate(group, cfg.price), parts };
  }).sort((a, b) => a.day.localeCompare(b.day));
  const byProvider = groupRows(rows, r => r.provider).map(group => {
    const total = emptyUsage();
    for (const row of group) addUsage(total, row);
    return { provider: group[0].provider, ...total };
  }).sort((a, b) => b.input - a.input);

  const ordered = [...wanted].sort();
  return {
    from: ordered[0] ?? "", to: ordered[ordered.length - 1] ?? "", days,
    files: files.length - skipped, skipped, executionsTotal, topExecutions, topSessions, errorEvents,
    ...aggregate(rows, cfg.price), byDay, byModel, byModelTotal, byProvider,
    byHour: [],
    byHour24: mergeHours(hourly, cfg.price, today),
    byHour24Prev: mergeHours(hourly, cfg.price, yesterday),
  };
}

/** 读账本：只调宿主的只读工具，不改任何东西。旧宿主没有这个工具就算了。 */
async function ledgerOf(ctx: Context, days: number, permission: string = "ask") {
  // 对账要调下游工具 usage_today 的权限沿调用者传，不替调用者升级成 full。
  if (permission !== "full") return { ok: false, error: "对账需要 full 权限，本次调用没有，已跳过" };
  try {
    const call = (ctx.tools as any).call;
    if (typeof call !== "function") return { ok: false, error: "宿主没有 tools.call" };
    const reply = await call("usage_today", { days }, { permission } as any);
    if (!reply || reply.ok !== true) return { ok: false, error: String(reply?.result ?? "账本没有回话") };
    return { ok: true, data: reply.result };
  } catch (error: any) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

const n = (value: number) => Math.round(value).toLocaleString("en-US");
const money = (value: number | null) => value === null ? "—" : "$" + value.toFixed(4);

function reportText(s: Summary) {
  const lines: string[] = [];
  lines.push(`用量日检 ${s.from} ~ ${s.to}（${s.days} 天，${s.executionsTotal} 个执行）`);
  lines.push(`请求 ${n(s.rounds)} 次 · 输入 ${n(s.input)} · 输出 ${n(s.output)} · 缓存命中 ${n(s.cached)}（${s.input ? ((s.cached / s.input) * 100).toFixed(1) : "0"}%）`);
  lines.push(`参考金额 ${money(s.cost)}${s.pricedRounds === s.rounds ? "" : `（只算了配了价目的 ${n(s.pricedRounds)} 次）`}`);
  lines.push("按天：");
  for (const day of s.byDay) {
    lines.push(`  ${day.day}  请求 ${n(day.rounds)}  输入 ${n(day.input)}  输出 ${n(day.output)}  缓存 ${day.input ? ((day.cached / day.input) * 100).toFixed(1) : "0"}%  ${money(day.cost)}`);
  }
  lines.push("按模型：");
  for (const row of s.byModel.slice(0, 8)) {
    lines.push(`  ${row.provider}|${row.modelId}（${row.model}）  ${n(row.rounds)} 次  输入 ${n(row.input)}  ${money(row.cost)}`);
  }
  return lines.join("\n");
}

export function registerUsageTools(ctx: Context, disposers: Array<() => void>) {
  disposers.push(ctx.tools.register({
    name: "usage_daily",
    description:
      "从执行日志统计模型用量：按天、按模型给出请求次数、输入/输出 token、缓存命中率；" +
      "配了价目还会给参考金额。要的是「真实花了多少」，账本数不准，用这个。" +
      "同一份结果里带对账：宿主账本每轮只记最后一笔请求，覆盖多少一并给出。只读。",
    schema: {
      type: "object",
      properties: {
        days: { type: "integer", description: "看最近几天，默认 1，最多 60", minimum: 1, maximum: 60 },
      },
      additionalProperties: false,
    },
    danger: "safe",
    async run(args: any, session: any) {
      const days = dayCount(args?.days, 1);
      const permission = String(session?.permission ?? "ask");
      const scopeSession = permission === "full" ? undefined : String(session?.id ?? "");
      if (permission !== "full" && !scopeSession) {
        return { text: "没有可统计的范围：当前调用既没有 full 权限，也拿不到会话 id。", summary: null };
      }
      const cfg = await loadConfig(ctx);
      let summary: Summary;
      try { summary = await summarize(cfg, days, Date.now(), scopeSession); }
      catch (error) {
        return { text: "统计失败：" + (error instanceof Error ? error.message : String(error)), summary: null };
      }
      const ledger = await ledgerOf(ctx, days, permission);
      const covered = ledger.ok ? estimateCoverage(summary, ledger.data) : null;
      const tail = ledger.ok
        ? `账本（每轮最后一笔）：覆盖 ${covered ?? "算不出"}`
        : `账本没读到：${ledger.error}`;
      const scopeNote = scopeSession
        ? `范围：仅本会话（${scopeSession}）`
        : "范围：全部会话（full 权限）";
      return {
        text: reportText(summary) + "\n" + scopeNote + "\n" + tail,
        summary,
        ledger,
        covered,
      };
    },
  } as any));

  registerConsumption(ctx, disposers);
  registerPage(ctx, disposers);
}

function estimateCoverage(summary: Summary, ledger: any) {
  const rows = Array.isArray(ledger) ? ledger : (ledger?.days ?? ledger?.buckets ?? []);
  if (!Array.isArray(rows) || rows.length === 0) return null;
  let requests = 0;
  let input = 0;
  for (const row of rows) {
    requests += Number(row?.requests) || 0;
    input += Number(row?.input) || 0;
  }
  if (!summary.rounds) return null;
  return `${((requests / summary.rounds) * 100).toFixed(1)}%（请求）/ ${summary.input ? ((input / summary.input) * 100).toFixed(1) : "0"}%（输入）`;
}

function csvCell(value: string | number | null) {
  if (value === null) return "";
  if (typeof value === "number") return String(value);
  // Excel 可能将来自日志的名称解释为公式。
  const text = /^\s*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value;
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

function exportCsv(summary: Summary) {
  const lines = ["day,provider,modelId,model,rounds,input,output,cached,cost,reasoning,avgTotalMs,avgFirstTextMs"];
  for (const r of summary.byModel) {
    lines.push([r.day, r.provider, r.modelId, r.model, r.rounds, r.input, r.output, r.cached,
      r.cost, r.reasoning, r.avgTotalMs, r.avgFirstTextMs].map(csvCell).join(","));
  }
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

function registerPage(ctx: Context, disposers: Array<() => void>) {
  const web: any = ctx.web;
  if (!web || typeof web.page !== "function") return;
  const page = web.page("/plugins/ledger/", async (_req: any, res: any) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(chartShell((await loadConfig(ctx)).price, VERIFIED));
  }, { title: "账本", settings: true, navigation: true });
  if (typeof page === "function") disposers.push(page);

  // 图表数据：主页只拿数字，不拿表格 HTML。
  const daysJson = web.page("/plugins/ledger/days", async (req: any, res: any) => {
    const url = new URL(req.url ?? "/", "http://local");
    const days = dayCount(url.searchParams.get("days"));
    const cfg = await loadConfig(ctx);
    let payload: any;
    const offset = url.searchParams.get("offset") === "1" ? 1 : 0;
    try { payload = { ok: true, summary: await summarize(cfg, days, Date.now(), undefined, offset) }; }
    catch (e: any) { payload = { ok: false, error: String(e?.message ?? e) }; }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(payload));
  });
  if (typeof daysJson === "function") disposers.push(daysJson);

  const csv = web.page("/plugins/ledger/export.csv", async (req: any, res: any) => {
    const raw = new URL(req.url ?? "/", "http://local").searchParams.get("days");
    const days = dayCount(raw);
    let summary: Summary;
    try { summary = await summarize(await loadConfig(ctx), days); }
    catch (error: any) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end(String(error?.message ?? error));
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="ledger-${summary.from}_${summary.to}.csv"`,
      "Cache-Control": "no-store",
    });
    res.end(exportCsv(summary));
  });
  if (typeof csv === "function") disposers.push(csv);

  // 设置保存：web.page 只挂 GET，POST 会 404。表单走这条 POST。
  if (typeof web.api === "function") {
    const saveRoute = web.api("/plugins/ledger/save", async (req: any, res: any) => {
      try {
        const body = await readForm(req);
        const cfg = await loadConfig(ctx);
        const raw = (await ctx.config.read<Record<string, any>>("config.json").catch(() => null)) ?? {};
        const next: Config = {
          ...cfg,
          ...raw,
          logDir: String(body.logDir ?? cfg.logDir).trim(),
          timezone: String(body.timezone ?? cfg.timezone).trim() || DEFAULTS.timezone,
        };
        if (body.price) {
          try { next.price = JSON.parse(String(body.price)); } catch { next.price = cfg.price; }
        }
        await ctx.config.save("config.json", next);
        res.writeHead(303, { Location: "/plugins/ledger/" });
        res.end();
      } catch (error: any) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("保存失败：" + String(error?.message ?? error));
      }
    });
    if (typeof saveRoute === "function") disposers.push(saveRoute);
  }

  // 价目表：页面上粘贴或选文件，走这里存盘。只改 price 一项，别的字段原样留着。
  if (typeof web.api === "function") {
    const priceRoute = web.api("/plugins/ledger/price", async (req: any, res: any) => {
      const send = (code: number, payload: any) => {
        res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify(payload));
      };
      try {
        const body = await readJson(req);
        const price = normalizePrice(body?.price);
        await ctx.config.save("config.json", { ...((await ctx.config.read<Record<string, any>>("config.json").catch(() => null)) ?? {}), price });
        send(200, { ok: true, count: Object.keys(price).length, verified: VERIFIED });
      } catch (e: any) {
        send(400, { ok: false, error: String(e?.message ?? e) });
      }
    });
    if (typeof priceRoute === "function") disposers.push(priceRoute);
  }

  // 明细页：原来那张表，带 1/7/30 切换。
  const detail = web.page("/plugins/ledger/detail", async (req: any, res: any) => {
    const url = new URL(req.url ?? "/", "http://local");
    const days = dayCount(url.searchParams.get("days"));
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(renderShell(days));
  }, { title: "账本详情" });
  if (typeof detail === "function") disposers.push(detail);

  // 数据接口：只回 JSON，页面自己填进去。
  const data = web.page("/plugins/ledger/log", async (req: any, res: any) => {
    const url = new URL(req.url, "http://local");
    const days = dayCount(url.searchParams.get("days"));
    const cfg = await loadConfig(ctx);
    let summary: Summary | null = null;
    let error = "";
    try { summary = await summarize(cfg, days); } catch (e: any) { error = String(e?.message ?? e); }
    const ledger = summary ? await ledgerOf(ctx, days) : { ok: false, error: "" };
    let sessions: any = null;
    if (cfg.logDir) {
      try { sessions = await sessionUsage(ctx, "all", days); }
      catch (e: any) { sessions = { ok: false, error: String(e?.message ?? e) }; }
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: !error, error, html: renderBody(cfg, days, summary, error, ledger, sessions) }));
  });
  if (typeof data === "function") disposers.push(data);
}

function readForm(req: any) {
  return new Promise<Record<string, any>>((done, fail) => {
    let text = "";
    req.on("data", (chunk: any) => { text += chunk; });
    req.on("end", () => {
      try {
        if (!text.trim()) return done({});
        const type = String(req.headers?.["content-type"] ?? "");
        if (type.includes("application/json")) return done(JSON.parse(text));
        const out: Record<string, string> = {};
        for (const [key, value] of new URLSearchParams(text)) out[key] = value;
        done(out);
      } catch (error: any) {
        fail(new Error("解析请求体失败：" + (error?.message ?? error)));
      }
    });
    req.on("error", () => fail(new Error("读取请求体失败")));
  });
}

function readJson(req: any) {
  return new Promise<any>((done, fail) => {
    let text = "";
    req.on("data", (chunk: any) => { text += chunk; });
    req.on("end", () => {
      try { done(text.trim() ? JSON.parse(text) : {}); }
      catch (e: any) { fail(new Error("JSON 解析失败：" + (e?.message ?? e))); }
    });
    req.on("error", () => fail(new Error("读取请求体失败")));
  });
}

/** 价目只认 {"键": {input, output, cached}}，单位 美元/百万 token；非法值直接拒，不静默改。 */
function normalizePrice(input: any): Record<string, Price> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("price 必须是一个对象");
  const keys = Object.keys(input);
  if (!keys.length) throw new Error("价目表是空的，至少留一条");
  if (keys.length > 200) throw new Error(`条目太多（${keys.length}），最多 200 条`);
  const out: Record<string, Price> = {};
  for (const key of keys) {
    const name = key.trim();
    if (!name || name.length > 120) throw new Error(`键名不合规：${key}`);
    const row = (input as any)[key];
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error(`${name} 的值必须是对象`);
    const clean: Price = {};
    for (const field of ["input", "output", "cached"] as const) {
      const value = (row as any)[field];
      if (value === undefined || value === null || value === "") continue;
      const num = Number(value);
      if (!Number.isFinite(num) || num < 0 || num > 1e6) throw new Error(`${name} 的 ${field} 不是有效单价：${value}`);
      clean[field] = num;
    }
    if (clean.input === undefined && clean.output === undefined) throw new Error(`${name} 至少要填 input 或 output`);
    out[name] = clean;
  }
  return out;
}

function readBody(req: any) {
  return new Promise<Record<string, string>>((resolveBody) => {
    let text = "";
    req.on("data", (chunk: any) => { text += chunk; });
    req.on("end", () => {
      const out: Record<string, string> = {};
      try {
        for (const [key, value] of new URLSearchParams(text)) out[key] = value;
      } catch { /* 空体 */ }
      resolveBody(out);
    });
    req.on("error", () => resolveBody({}));
  });
}

function renderSessions(sessions: any): string {
  if (!sessions?.ok) {
    return `<h2>会话累计</h2><div class="err">读不到：${esc(sessions?.error ?? "宿主没有 sessions.context")}</div>`;
  }
  const rows = Array.isArray(sessions.sessions) ? sessions.sessions : [];
  const c = sessions.chat ?? { requests: 0, input_tokens: 0, output_tokens: 0 };
  let out = `<h2>会话累计</h2>
<p class="sub">宿主 sessions.context() 给的是每个会话的全量计数，比账本准（后者每轮只记最后一笔）。${esc(sessions.persona ?? "")} · ${rows.length} 个会话 · 请求 <b>${n(c.requests)}</b> 次 · 输入 <b>${n(c.input_tokens)}</b> · 输出 <b>${n(c.output_tokens)}</b></p>`;
  if (!rows.length) return out;
  out += `<table><thead><tr><th>会话</th><th>请求</th><th>输入</th><th>输出</th></tr></thead><tbody>`;
  for (const row of rows.slice(0, 20)) {
    const chat = row.chat ?? { requests: 0, input_tokens: 0, output_tokens: 0 };
    out += `<tr><td>${esc(row.name)}\n<span style="opacity:.55">${esc(row.id)}</span></td><td>${n(chat.requests)}</td><td>${n(chat.input_tokens)}</td><td>${n(chat.output_tokens)}</td></tr>`;
  }
  out += `</tbody></table>`;
  return out;
}

function esc(value: unknown) {
  return String(value ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));
}

const HEAD = `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>账本</title>
<style>
:root{color-scheme:light dark}
body{font:14px/1.6 system-ui,"Segoe UI",sans-serif;margin:0;padding:20px 22px 40px;max-width:1000px}
h1{font-size:18px;margin:0 0 4px}\nh2{font-size:14px;margin:22px 0 6px}
p.sub{margin:0 0 18px;opacity:.65;font-size:13px}
table{border-collapse:collapse;width:100%;margin:8px 0 22px;font-variant-numeric:tabular-nums}
th,td{padding:6px 10px;border-bottom:1px solid rgba(128,128,128,.28);text-align:right;white-space:nowrap}
th:first-child,td:first-child{text-align:left}
th{font-weight:600;font-size:12.5px;opacity:.75;border-bottom-width:1px}
.bar{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin:0 0 16px}
.bar a{padding:5px 11px;border:1px solid rgba(128,128,128,.4);border-radius:6px;text-decoration:none;color:inherit;font-size:13px}
.bar a.on{background:#5b46d6;border-color:#5b46d6;color:#fff}
.warn{padding:10px 12px;border-left:3px solid #d29a2a;background:rgba(210,154,42,.1);border-radius:4px;margin:0 0 18px;font-size:13px}
.err{padding:10px 12px;border-left:3px solid #d24a4a;background:rgba(210,74,74,.1);border-radius:4px}
label{display:block;font-size:12.5px;opacity:.75;margin:10px 0 3px}
input,textarea{width:100%;box-sizing:border-box;padding:7px 9px;border:1px solid rgba(128,128,128,.4);border-radius:5px;font:13px/1.5 ui-monospace,Consolas,monospace;background:transparent;color:inherit}
button{margin-top:12px;padding:7px 16px;border:0;border-radius:6px;background:#5b46d6;color:#fff;font-size:13px;cursor:pointer}
details{margin:0 0 18px}summary{cursor:pointer;font-size:13px;opacity:.8}
</style>`;

const TABS = (days: number) =>
  [1, 7, 30].map((d) => `<a class="${d === days ? "on" : ""}" href="?days=${d}">${d} 天</a>`).join("");

function renderBody(cfg: Config, days: number, summary: Summary | null, error: string, ledger: any, sessions?: any) {
  let body = "";
  if (error) {
    body += `<div class="err">${esc(error)}</div>`;
  } else if (summary) {
    const rate = summary.input ? ((summary.cached / summary.input) * 100).toFixed(1) : "0.0";
    body += `<p class="sub">${esc(summary.from)} ~ ${esc(summary.to)} · ${summary.executionsTotal} 个执行 · 请求 <b>${n(summary.rounds)}</b> 次 · 输入 <b>${n(summary.input)}</b> · 输出 <b>${n(summary.output)}</b> · 缓存命中 <b>${rate}%</b> · 参考 <b>${money(summary.cost)}</b></p>`;
    body += `<div class="warn">账本每轮对话只记最后一笔请求，日志记每一次。要看真实花销用这张表；想说明差在哪，看 <code>usage_daily</code> 结果末尾的对账行${
      ledger?.ok ? `（这次读出：${esc(JSON.stringify(ledger.data)).slice(0, 200)}）` : ""}</div>`;
    body += `<table><thead><tr><th>日期</th><th>请求</th><th>输入</th><th>输出</th><th>缓存命中</th><th>参考金额</th></tr></thead><tbody>`;
    for (const day of summary.byDay) {
      body += `<tr><td>${esc(day.day)}</td><td>${n(day.rounds)}</td><td>${n(day.input)}</td><td>${n(day.output)}</td><td>${day.input ? ((day.cached / day.input) * 100).toFixed(1) : "0.0"}%</td><td>${money(day.cost)}</td></tr>`;
    }
    body += `</tbody></table>`;
    body += `<table><thead><tr><th>模型</th><th>请求</th><th>输入</th><th>缓存</th><th>输出</th><th>参考金额</th></tr></thead><tbody>`;
    for (const row of summary.byModel) {
      body += `<tr><td>${esc(row.provider)}|${esc(row.modelId)} <span style="opacity:.6">${esc(row.model)}</span></td><td>${n(row.rounds)}</td><td>${n(row.input)}</td><td>${n(row.cached)}</td><td>${n(row.output)}</td><td>${money(row.cost)}</td></tr>`;
    }
    body += `</tbody></table>`;
  }
  if (sessions) {
    body += renderSessions(sessions);
  }
  body += `<details${cfg.logDir ? "" : " open"}><summary>设置</summary><form method="post" action="/plugins/ledger/save">
<label>执行日志目录（必填）</label>
<input name="logDir" value="${esc(cfg.logDir)}" placeholder="<宿主目录>\\logs\\executions">
<label>时区</label>
<input name="timezone" value="${esc(cfg.timezone)}">
<label>价目（JSON，单位 美元/百万 token；键写 provider|模型条目id 或 provider|模型名，留空就不算钱）</label>
<textarea name="price" rows="4">${esc(JSON.stringify(cfg.price, null, 2))}</textarea>
<button type="submit">保存</button>
</form></details>`;
  return body;
}

// 先把骨架吐出去（几十毫秒），数据再走 /data 取。
// 原来整页要扫几千个执行文件，7 秒才响应；宿主把插件页放在 iframe 里，
// 7 秒足够父页面重渲染几次、把这个 iframe 换掉，于是永远是白卡。
function renderShell(days: number) {
  return `${HEAD}<body><p class="sub" style="margin:0 0 6px"><a href="/plugins/ledger/" style="color:inherit">← 回图表</a></p><h1>账本 · 明细</h1>
<p class="sub">读执行日志统计真实用量，只读；不改宿主的任何文件。金额按你自己填的价目算，不是账单。</p>
<div class="bar">${TABS(days)}<a href="/plugins/ledger/export.csv?days=${esc(days)}" download>下载 CSV</a></div>
<div id="data"><p class="sub">正在统计…</p></div>
<script>
const box=document.getElementById("data");
fetch("/plugins/ledger/log?days=${days}",{cache:"no-store"})
  .then(r=>r.json())
  .then(j=>{
    if(typeof j.html!=="string") throw new Error(j.error||"未知");
    box.innerHTML=j.html;
  })
  .catch(e=>{box.classList.add("err");box.textContent="加载失败："+e.message;});
</script></body></html>`;
}

export { summarize as __summarize, costOf as __costOf };
