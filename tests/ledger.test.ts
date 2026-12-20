/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { apply } from "../index.ts";
import { summarize, type Config } from "../usage-log.ts";
import { temporaryDirectory } from "./temporary-directory.ts";

const ts = "2026-12-20T10:00:00Z", now = Date.parse(ts);
const old = "2026-12-19T23:59:00Z";
const event = (kind: string, data: object = {}, at = ts) => ({ ts: at, kind, data });
const context = event("context", { provider: "p", model_id: "fast", model: "m" });
function result(input: number, output: number, cached: number, reasoning?: number, data: object = {}, at = ts) {
  return event("model_result", {
    usage: { prompt_tokens: input, completion_tokens: output, prompt_tokens_details: { cached_tokens: cached },
      completion_tokens_details: reasoning == null ? undefined : { reasoning_tokens: reasoning } },
    ...data,
  }, at);
}
async function log(cfg: Config, session: string, name: string, events: object[]) {
  const dir = join(cfg.logDir, session);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name + ".jsonl"), events.map(e => JSON.stringify(e)).join("\n") + "\n{");
}
async function fixture(t: TestContext) {
  const cfg: Config = { logDir: await temporaryDirectory(t), timezone: "UTC",
    price: { "p|fast": { input: 2, output: 4, cached: 1 }, "p|m": { input: 3, output: 6 } } };
  await log(cfg, "a", "20261219-night", [
    { ...context, ts: old }, event("error", {}, old), result(10, 5, 0, 1, { performance: { total_ms: 900 } }, old),
    result(100, 20, 80, 10, { performance: { total_ms: 100, first_text_ms: 25 } }),
    result(200, 30, 40, 50, { performance: { total_ms: 300, first_text_ms: null }, finish_reason: "length" }),
    event("error"),
  ]);
  await log(cfg, "a", "20261220-legacy", [
    event("context", { provider: "q", model: "legacy" }), result(500, 50, 0),
  ]);
  await log(cfg, "a", "20261219-out", [event("error", {}, old)]);
  await log(cfg, "b", "20261220-other", [
    context, result(100, 10, 0, 0, { performance: { total_ms: 0, first_text_ms: 0 } }),
    event("context", { model_id: "slow", model: "m" }),
    result(400, 10, 80, 4, { performance: { total_ms: 2000, first_text_ms: "1" } }),
  ]);
  await log(cfg, "a", "20261101-cutoff", [event("error")]);
  return cfg;
}

test("scope, midnight context, legacy rows, missing first text, cost and counts", async t => {
  const cfg = await fixture(t);
  const s = await summarize(cfg, 1, now, "a");
  assert.equal(s.files, 3);
  assert.equal(s.executionsTotal, 2);
  assert.equal(s.errorEvents, 1);
  assert.equal(s.rounds, 3);
  assert.equal(s.pricedRounds, 2);
  assert.equal(s.reasoningPct, 40);
  assert.equal(s.byProvider.length, 2);
  assert.deepEqual(s.byProvider, [
    { provider: "q", rounds: 1, input: 500, output: 50, cached: 0, cost: null },
    { provider: "p", rounds: 2, input: 300, output: 50, cached: 120, cost: 0.00068 },
  ]);
  assert.deepEqual(s.topExecutions[0], { file: "20261219-night.jsonl", session: "a", startedAt: old,
    requests: 2, input: 300, output: 50, cached: 120, cost: 0.00068, sessionName: null });
  for (const r of [s, s.byDay[0], s.byModel[1], s.byModelTotal[1]]) {
    assert.equal(r.totalMsN, 2);
    assert.equal(r.avgTotalMs, 200);
    assert.equal(r.p50TotalMs, 200);
    assert.equal(r.firstTextMsN, 1);
    assert.equal(r.avgFirstTextMs, 25);
    assert.equal(r.p50FirstTextMs, 25);
    assert.equal(r.reasoning, 40);
    assert.equal(r.reasoningN, 2);
    assert.equal(r.reasoningCost, 0.00016);
    assert.equal(r.saved, 0.00012);
    assert.equal(r.truncated, 1);
    assert.equal(r.cost, 0.00068);
  }
  const legacy = s.byModel[0];
  assert.equal(legacy.modelId, "legacy");
  assert.equal(legacy.totalMsN, 0);
  assert.equal(legacy.firstTextMsN, 0);
  assert.equal(legacy.reasoningN, 0);
  for (const field of ["avgTotalMs", "avgFirstTextMs", "p50TotalMs", "p50FirstTextMs", "reasoning",
    "reasoningPct", "reasoningCost", "saved", "cost"] as const) assert.equal(legacy[field], null);
  assert.equal(s.byHour24.length, 24);
  assert.equal(s.byHour24[10].rounds, 3);
  assert.ok(!("avgTotalMs" in s.byHour24[10]));
});

test("weighted cross-day model metrics, zero samples and context-specific pricing", async t => {
  const cfg = await fixture(t);
  const s = await summarize(cfg, 2, now);
  const m = s.byModelTotal[0];
  assert.equal(m.days, 2);
  assert.equal(m.label, "m");
  assert.equal(m.rounds, 5);
  assert.equal(m.avgTotalMs, 660);
  assert.equal(m.p50TotalMs, 300);
  assert.equal(m.firstTextMsN, 2);
  assert.equal(m.avgFirstTextMs, 12.5);
  assert.equal(m.reasoningN, 5);
  assert.equal(m.reasoning, 45);
  assert.equal(m.reasoningPct, 60);
  assert.ok(Math.abs(m.reasoningCost! - 0.000188) < 1e-12);
  assert.equal(m.saved, 0.00012);
  assert.equal(s.byModel.find(r => r.modelId === "slow")!.saved, 0);
  assert.equal(s.byProvider[0].provider, "p");
  assert.equal(s.byProvider[0].input, 810);
  assert.equal(s.topExecutions[0].session, "b");
  assert.ok(Math.abs(s.topExecutions[0].cost! - 0.0015) < 1e-12);
  assert.equal(s.byDay[0].avgFirstTextMs, null);
  assert.equal(s.byDay[1].p50TotalMs, 200);
  assert.equal(s.executionsTotal, 4);
  assert.equal(s.errorEvents, 3);
});

test("unpriced top ten, error-only executions and results without usage", async t => {
  const cfg = { logDir: await temporaryDirectory(t), timezone: "UTC", price: {} };
  for (let i = 1; i <= 12; i++) await log(cfg, "a", "20261220-" + i, [context, result(i, 1, 0)]);
  await log(cfg, "b", "20261220-error", [event("error")]);
  await log(cfg, "b", "20261220-empty", [event("model_result", { finish_reason: "length" })]);
  const s = await summarize(cfg, 1, now);
  assert.equal(s.executionsTotal, 14);
  assert.equal(s.errorEvents, 1);
  assert.equal(s.truncated, 1);
  assert.deepEqual(s.topExecutions.map(e => e.input), [12,11,10,9,8,7,6,5,4,3]);
  const b = await summarize(cfg, 1, now, "b");
  assert.equal(b.topExecutions.reduce((a, e) => a + e.requests, 0), 1);
  assert.equal(b.cost, null);
});

test("local midnight, capped cached tokens, missing samples and explicit zeros", async t => {
  const cfg: Config = { logDir: await temporaryDirectory(t), timezone: "Asia/Shanghai",
    price: { "p|fast": { input: 2, cached: 1, output: 4 } } };
  await log(cfg, "a", "20261219-local", [
    { ...context, ts: old }, result(10, 3, 15, 0, {
      elapsed_ms: 123, performance: { total_ms: "100", first_text_ms: null },
    }, old),
  ]);
  const s = await summarize(cfg, 1, now);
  assert.equal(s.byDay[0].day, "2026-12-20");
  assert.equal(s.totalMsN, 0);
  assert.equal(s.avgTotalMs, null);
  assert.equal(s.firstTextMsN, 0);
  assert.equal(s.avgFirstTextMs, null);
  assert.equal(s.saved, 0.00001);
  assert.equal(s.cost, 0.000022);
  assert.equal(s.reasoning, 0);
  assert.equal(s.reasoningPct, 0);
  assert.equal(s.reasoningN, 1);
  assert.equal(s.reasoningCost, 0);
  const unpriced = await summarize({ ...cfg, price: {} }, 1, now);
  assert.equal(unpriced.reasoningCost, null);
  assert.equal(unpriced.saved, null);
  assert.equal(unpriced.byProvider[0].cost, null);
});

test("session names from memory/index.json, blank or missing names and broken index", async t => {
  const root = await temporaryDirectory(t);
  const cfg: Config = { logDir: join(root, "logs", "executions"), timezone: "UTC", price: {} };
  await log(cfg, "a", "20261220-named", [context, result(10, 1, 0)]);
  await log(cfg, "b", "20261220-blank", [context, result(5, 1, 0)]);
  await mkdir(join(root, "memory"), { recursive: true });
  const index = join(root, "memory", "index.json");
  await writeFile(index, JSON.stringify({ sessions: { a: { name: "勘 · Github 仓库" }, b: { name: "   " }, c: { name: "没执行" } } }));
  const named = Object.fromEntries((await summarize(cfg, 1, now)).topExecutions.map(e => [e.session, e.sessionName]));
  assert.deepEqual(named, { a: "勘 · Github 仓库", b: null });
  await writeFile(index, "{broken");
  const broken = await summarize(cfg, 1, now);
  assert.ok(broken.topExecutions.every(e => e.sessionName === null));
});

async function handlers(cfg: Config) {
  const pages = new Map(), apis = new Map(), tools = new Map();
  const register = (map: Map<string, unknown>) => (path: string, handler: unknown) => {
    assert.ok(!map.has(path), "duplicate registration: " + path);
    map.set(path, handler);
    return () => map.delete(path);
  };
  await apply({
    config: { read: async () => cfg }, logger: { info() {} },
    tools: { register: (tool: any) => register(tools)(tool.name, tool) },
    web: { page: register(pages), api: register(apis) },
  } as any);
  for (const name of ["usage_daily", "ledger_today", "usage_sessions"]) assert.ok(tools.has(name));
  for (const name of ["save", "price"]) assert.ok(apis.has("/plugins/ledger/" + name));
  for (const name of ["", "days", "log", "detail", "export.csv"]) assert.ok(pages.has("/plugins/ledger/" + name));
  assert.ok(!apis.has("/plugins/ledger/export.csv"));
  return async (path: string, expectedStatus = 200) => {
    const url = "/plugins/ledger/" + path;
    let status = 0, headers: Record<string, string> = {}, body = "";
    await pages.get(url.split("?")[0])({ url, method: "GET" }, {
      writeHead(code: number, values: Record<string, string>) { status = code; headers = values; },
      end(data: string) { body = data; },
    });
    assert.equal(status, expectedStatus);
    return { headers, body };
  };
}

test("GET CSV, BOM, correct columns and row count, escaping, dates and download link", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const cfg = await fixture(t);
  await log(cfg, "a", "20261220-csv", [
    event("context", { provider: "=p", model_id: "a,b", model: 'x"y' }), result(1, 1, 0),
  ]);
  const get = await handlers(cfg);
  const { headers, body } = await get("export.csv?days=0");
  assert.equal(headers["Content-Type"], "text/csv; charset=utf-8");
  assert.equal(headers["Content-Disposition"], 'attachment; filename="ledger-2026-12-20_2026-12-20.csv"');
  assert.equal(Buffer.from(body).subarray(0, 3).toString("hex"), "efbbbf");
  const lines = body.slice(1).trimEnd().split("\r\n");
  assert.equal(lines[0], "day,provider,modelId,model,rounds,input,output,cached,cost,reasoning,avgTotalMs,avgFirstTextMs");
  assert.equal(lines.length, 5);
  assert.ok(lines.includes("2026-12-20,q,legacy,legacy,1,500,50,0,,,,"));
  assert.ok(lines.includes("2026-12-20,'=p,\"a,b\",\"x\"\"y\",1,1,1,0,,,,"));
  assert.ok(lines.some(line => line.startsWith("2026-12-20,p,fast,m,3,400,60,120,") && line.endsWith(",40,133.33333333333334,12.5")));
  const wide = await get("export.csv?days=999");
  assert.match(wide.headers["Content-Disposition"], /ledger-2026-10-22_2026-12-20/);
  assert.match((await get("detail?days=30")).body, /export\.csv\?days=30" download>下载 CSV/);
});

test("render dashboard script with returned JSON, missing metrics and escaped labels", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const cfg = await fixture(t);
  await log(cfg, "a", "20261220-html", [event("context", { provider: "<x>", model: "model" }), result(1, 1, 0)]);
  const get = await handlers(cfg);
  const data = JSON.parse((await get("days?days=1")).body);
  const script = (await get("")).body.split("<script>").at(-1)!.split("</script>")[0];
  const box = { innerHTML: "", textContent: "", querySelectorAll: () => [], parentNode: { insertBefore() {} } };
  const document = { getElementById: (id: string) => id === "chart" ? box : null, createElement: () => ({}) };
  await runInNewContext(script, { window: {}, document, fetch: async () => ({ json: () => data }) });
  await new Promise(r => setTimeout(r, 0));
  for (const label of ["平均每次耗时", "平均首字", "思考占比", "缓存省下", "最贵的执行", "失败 / 截断", "按 provider",
    "n=4", "n=2", "&lt;x&gt;", "—"]) assert.ok(box.innerHTML.includes(label), label);
  assert.ok(!box.innerHTML.includes("<x>"));
});

test("yesterday offset (offset=1) and the yesterday hour chart", async t => {
  const cfg = await fixture(t);
  // 今天的汇总里也带昨天的钟点图（byHour24Prev），不受统计范围影响
  const today = await summarize(cfg, 1, now, "a");
  assert.equal(today.byHour24Prev.length, 24);
  assert.equal(today.byHour24Prev[23].rounds, 1);
  assert.equal(today.byHour24[10].rounds, 3);
  // offset=1：窗口整体退一天 = 只看昨日
  const y = await summarize(cfg, 1, now, "a", 1);
  assert.equal(y.from, "2026-12-19");
  assert.equal(y.to, "2026-12-19");
  assert.equal(y.rounds, 1);
  assert.equal(y.errorEvents, 2);
  assert.equal(y.executionsTotal, 2);
  assert.equal(y.byHour24Prev[23].rounds, 1);
  assert.equal(y.byHour24[10].rounds, 3);
  // 最贵的会话：按会话汇总，金额高的在前，输入合计与总输入一致
  const all = await summarize(cfg, 1, now);
  assert.equal(all.topSessions.length, 2);
  assert.equal(all.topSessions[0].session, "b");
  assert.equal(all.topSessions[0].requests, 2);
  assert.equal(all.topSessions[1].session, "a");
  assert.equal(all.topSessions.reduce((acc, r) => acc + r.input, 0), all.input);
  // 接口层：days?days=1&offset=1 的 from/to 也跟着退，byHour24Prev 仍给
  t.mock.timers.enable({ apis: ["Date"], now });
  const get = await handlers(cfg);
  const body = JSON.parse((await get("days?days=1&offset=1")).body);
  assert.equal(body.summary.from, "2026-12-19");
  assert.equal(body.summary.to, "2026-12-19");
  assert.equal(body.summary.byHour24Prev[23].rounds, 1);
});

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

async function dashboard(cfg: Config, fetch: (url: string) => Promise<unknown>) {
  const script = (await (await handlers(cfg))("")).body.split("<script>").at(-1)!.split("</script>")[0];
  const buttons = ["y", "1", "7", "30"].map(value => ({
    className: value === "1" ? "on" : "", getAttribute: () => value, onclick() {},
  }));
  const yesterday = { getAttribute: () => "y", onclick() {} };
  const box = { innerHTML: "", parentNode: { insertBefore() {} },
    querySelectorAll: (key: string) => key === "[data-carddays]" ? buttons : key === "[data-hourday]" ? [yesterday] : [] };
  const document = { getElementById: (id: string) => id === "chart" ? box : null, createElement: () => ({}) };
  const vm: any = { window: {}, document, fetch };
  runInNewContext(script, vm);
  await flush();
  return { box, vm, buttons, yesterday };
}

test("pending selection, out-of-order responses, yesterday hours and retry", async t => {
  const cfg = await fixture(t);
  const data = await summarize(cfg, 1, now);
  const pending = new Map<string, (body: object) => void>();
  const { box, yesterday, buttons } = await dashboard(cfg, url => new Promise(resolve => {
    pending.set(url.split("?")[1], body => resolve({ json: () => body }));
  }));
  const send = async (key: string, data: object) => {
    assert.ok(pending.has(key));
    pending.get(key)!(data);
    pending.delete(key);
    await flush();
  };
  // 统计范围默认「今日」：初次就取 days=1；图表/排名仍取 days=7
  assert.ok(pending.has("days=1") && pending.has("days=7"));
  await send("days=7", { ok: true, summary: data });
  await send("days=1", { ok: true, summary: data });
  assert.ok(box.innerHTML.includes('data-carddays="1" class="on"'));
  buttons[0].onclick();
  assert.equal(buttons[1].className, "on", "keep old highlight while old data is visible");
  buttons[1].onclick();
  yesterday.onclick();
  await flush();
  assert.ok(box.innerHTML.includes('data-carddays="1" class="on"'));
  assert.ok(box.innerHTML.includes('data-hourday="y" class="on"'));
  assert.ok(box.innerHTML.includes("23:00 · 10"));
  const latest = box.innerHTML;
  await send("days=1&offset=1", { ok: false, error: "late" });
  assert.equal(box.innerHTML, latest);
  buttons[0].onclick();
  await send("days=1&offset=1", { ok: false, error: "<oops>" });
  assert.ok(box.innerHTML.includes("&lt;oops&gt;"));
  buttons[0].onclick();
  await send("days=1&offset=1", { ok: true });
  assert.ok(box.innerHTML.includes("缺少统计结果"));
  buttons[0].onclick();
  await send("days=1&offset=1", { ok: true, summary: await summarize(cfg, 1, now, undefined, 1) });
  assert.ok(box.innerHTML.includes('data-carddays="y" class="on"'));
});

test("zero and unknown amounts differ on both charts and in ranking", async t => {
  const cfg = await fixture(t);
  const summary = await summarize({ ...cfg, price: {} }, 1, now);
  const { vm } = await dashboard(cfg, async () => ({ json: () => ({ ok: true, summary }) }));
  const rank = vm.ranking([{ label: "unknown", cost: null }, { label: "free", cost: 0 }], "cost");
  assert.ok(rank.indexOf("free") < rank.indexOf("unknown"));
  for (const [fn, slots] of [[vm.hour24Chart, summary.byHour24], [vm.dayChart, summary.byDay]] as const) {
    assert.match(fn(slots, "cost"), /未配价目/);
    const free = fn(slots.map(s => ({ ...s, cost: s.rounds ? 0 : null })), "cost");
    assert.ok(free.includes("$0.0000") && !free.includes("还没有记录"));
  }
  for (const key of ["chartdays", "rankdays", "rankmetric", "metric"]) assert.ok(vm.box.innerHTML.includes("data-" + key));
});

test("negative cache savings, untrusted long session name and model labels", async t => {
  const root = await temporaryDirectory(t);
  const cfg = { logDir: join(root, "logs", "executions"), timezone: "UTC", price: { fast: { input: 1, cached: 2, output: 0 } } };
  await log(cfg, "a", "20261220-x", [event("context", { provider: "<p>", model_id: "fast", model: '<img src="x">' }),
    result(1e6, 0, 1e6)]);
  await mkdir(join(root, "memory"));
  await writeFile(join(root, "memory", "index.json"), JSON.stringify({ sessions: { a: { name: '<svg>"&' + "长".repeat(500) } } }));
  const summary = await summarize(cfg, 1, now);
  assert.equal(summary.saved, -1);
  const { box } = await dashboard(cfg, async () => ({ json: () => ({ ok: true, summary }) }));
  assert.ok((await (await handlers(cfg))("")).body.includes("overflow-wrap:anywhere"));
  for (const part of ["&lt;p&gt;", "&lt;img", "&lt;svg&gt;&quot;&amp;", "缓存多付", "$1.0000"])
    assert.ok(box.innerHTML.includes(part), part);
  assert.doesNotMatch(box.innerHTML, /<img|<svg|undefined|NaN/);
});

test("missing price components, invalid rates and explicit free rates", async t => {
  const cfg = { logDir: await temporaryDirectory(t), timezone: "UTC", price: {} };
  await log(cfg, "a", "20261220-x", [context, result(10, 1, 5, 1)]);
  for (const fast of [{ output: 1 }, { input: -2, output: 1 }, { input: 2, output: 1, cached: -1 }]) {
    const s = await summarize({ ...cfg, price: { fast } }, 1, now);
    assert.deepEqual([s.cost, s.saved, s.pricedRounds, s.reasoningCost], [null, null, 0, 0.000001]);
  }
  const free = await summarize({ ...cfg, price: { fast: { input: 0, output: 0 } } }, 1, now);
  assert.deepEqual([free.cost, free.saved, free.pricedRounds], [0, 0, 1]);
  await log(cfg, "a", "20261220-y", [context, result(10, 0, 5)]);
  const partial = await summarize({ ...cfg, price: { fast: { input: 2, cached: 1 } } }, 1, now);
  assert.deepEqual([partial.rounds, partial.pricedRounds, partial.saved, partial.cost,
    partial.byHour24[10].cost, partial.topSessions[0].cost], [2, 1, 0.00001, 0.000015, 0.000015, 0.000015]);
  const legacy = await summarize({ ...cfg, price: { fast: { input: "2", output: "1" } } as any }, 1, now);
  assert.deepEqual([legacy.cost, legacy.saved, legacy.pricedRounds], [0.000041, 0, 2]);
});


test("calendar windows at both DST changes, repeated and missing hours", async t => {
  const cfg = { logDir: await temporaryDirectory(t), timezone: "America/New_York", price: {} };
  for (const [stamp, date, before, today, hour] of [
    ["20260308", "2026-03-08", "2026-03-07", "2026-03-09T04:15:00Z", 3],
    ["20261101", "2026-11-01", "2026-10-31", "2026-11-02T04:45:00Z", 1],
  ] as const) {
    const fall = hour === 1;
    await log(cfg, "a", stamp, [
      result(11, 1, 0, 0, {}, date + "T01:15:00" + (fall ? "-04:00" : "-05:00")),
      result(19, 1, 0, 0, {}, date + (fall ? "T01:15:00-05:00" : "T03:15:00-04:00")),
    ]);
    const s = await summarize(cfg, 2, Date.parse(today), "a", fall ? 0 : 1);
    assert.deepEqual([s.from, s.to, s.days, s.input], [before, date, 2, 30]);
    const slots = fall ? s.byHour24 : s.byHour24Prev;
    assert.equal(slots.length, 24);
    assert.equal(slots[hour].input, fall ? 30 : 19);
    assert.equal(slots[2].rounds, 0);
    assert.equal(s.byHour24Prev[0].day, fall ? before : date);
  }
});

test("UTC filename before yesterday, Shanghai year boundary and Brisbane midnight", async t => {
  const cfg = { logDir: await temporaryDirectory(t), timezone: "Asia/Shanghai", price: {} };
  const at = Date.parse("2027-01-01T06:00:00Z");
  await log(cfg, "a", "20261230", [result(3, 0, 0, 0, {}, "2026-12-30T16:00:00Z")]);
  await log(cfg, "a", "20261231", [
    result(4, 0, 0, 0, {}, "2026-12-31T15:59:59.999Z"),
    result(5, 0, 0, 0, {}, "2026-12-31T16:00:00Z"),
  ]);
  const s = await summarize(cfg, 1, at);
  const y = await summarize(cfg, 1, at, undefined, 1);
  assert.deepEqual(s.byHour24Prev, y.byHour24Prev);
  assert.deepEqual([s.to, s.byHour24[0].input, y.to, y.byHour24Prev[23].input, y.input],
    ["2027-01-01", 5, "2026-12-31", 4, 7]);
  const b = await summarize({ ...cfg, timezone: "Australia/Brisbane" }, 1, at);
  assert.deepEqual([b.input, b.byHour24[1].input, b.byHour24[2].input], [9, 4, 5]);
});

test("days and offset normalization across GET, CSV and direct calls", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const cfg = { logDir: await temporaryDirectory(t), timezone: "UTC", price: {} };
  const get = await handlers(cfg);
  for (const [value, expected] of [["0", 1], ["-3", 1], ["2.9", 2], ["1e10", 60],
    ["NaN", 7], ["abc", 7], ["Infinity", 60], ["-Infinity", 1]] as const) {
    const s = JSON.parse((await get("days?days=" + value + "&offset=" + value)).body).summary;
    assert.deepEqual([s.days, s.to], [expected, "2026-12-20"]);
    const csv = await get("export.csv?days=" + value);
    assert.ok(csv.headers["Content-Disposition"].includes(s.from + "_" + s.to));
    assert.equal(csv.body.split("\r\n").length, 2);
    const direct = await summarize(cfg, Number(value), now, undefined, Number(value));
    assert.deepEqual([direct.days, direct.from, direct.to], [expected, s.from, s.to]);
  }
  const missing = await handlers({ ...cfg, logDir: "" });
  assert.match((await missing("export.csv", 400)).body, /日志目录/);
});

test("session scope matches only session directory, never a shared ancestor or filename", async t => {
  const cfg = { logDir: join(await temporaryDirectory(t), "logs", "executions"), timezone: "UTC", price: {} };
  await log(cfg, "logs", "20261220-a", [result(1, 1, 0)]);
  await log(cfg, "other", "20261220-b", [result(9, 1, 0)]);
  for (const [id, expected] of [["logs", 1], ["20261220-b.jsonl", 0], ["", 0]] as const)
    assert.equal((await summarize(cfg, 1, now, id)).input, expected);
});

test("cap cache per request before pricing, ignore invalid tokens and performance", async t => {
  const cfg = { logDir: await temporaryDirectory(t), timezone: "UTC", price: { fast: { input: 2, cached: 1, output: 4 } } };
  await log(cfg, "a", "20261220-a", [context,
    result(10, 2, 11, 9, { performance: { total_ms: -1, first_text_ms: "10" } }),
    result(10, 1, 0, -1, { performance: null }),
    result(-2, -1, -3), event("model_result", { usage: { prompt_tokens: "Infinity" } }),
    event("model_result", { usage: "oops", performance: { total_ms: 7 } }),
  ]);
  const s = await summarize(cfg, 1, now);
  assert.deepEqual([s.input, s.output, s.cached, s.rounds, s.reasoning, s.reasoningN, s.totalMsN, s.firstTextMsN],
    [20, 3, 10, 4, 2, 1, 1, 0]);
  assert.equal(s.saved, 0.00001);
  for (const r of [s, s.byDay[0], s.byProvider[0], s.topExecutions[0], s.topSessions[0], s.byHour24[10]])
    assert.equal(r.cost, 0.000042);
});

test("malformed records cannot drop a whole file or leave ghost hourly usage", async t => {
  const cfg = { logDir: await temporaryDirectory(t), timezone: "UTC", price: {} };
  await log(cfg, "a", "20261220-a", [context, result(1, 0, 0),
    { ts: { toString: false } }, event("context", { provider: { toString: false } }),
    result(2, 0, 0), event("model_result", { usage: { prompt_tokens: { toString: null } } })]);
  const s = await summarize(cfg, 1, now);
  assert.deepEqual([s.skipped, s.input, s.byHour24[10].input, s.byProvider[0]?.provider], [0, 3, 3, "p"]);
});

test("same model id changing model within an hour uses both prices and CSV labels", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const cfg = { logDir: await temporaryDirectory(t), timezone: "UTC", price: { m: { input: 1 }, n: { input: 3 } } };
  await log(cfg, "a", "20261220-a", [context, result(1e6, 0, 0),
    event("context", { model_id: "fast", model: "n" }), result(1e6, 0, 0)]);
  const s = await summarize(cfg, 1, now);
  assert.deepEqual([s.cost, s.byHour24[10].cost, s.byModel.length, s.executionsTotal], [4, 4, 2, 1]);
  const csv = (await (await handlers(cfg))("export.csv")).body;
  for (const label of ["m", "n"]) assert.ok(csv.includes(",p,fast," + label + ",1,1000000,"));
});

test("CSV quotes multiline Unicode and protects all formula prefixes", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const cfg = { logDir: await temporaryDirectory(t), timezone: "UTC", price: {} };
  for (const [i, prefix] of ["=", "+", "-", "@", "\t", "\r", "\n", " @"].entries())
    await log(cfg, "a", "20261220-" + i, [event("context", { provider: prefix + "值", model: '名,\r\n"行"' }), result(1, 1, 0)]);
  const csv = (await (await handlers(cfg))("export.csv")).body;
  for (const p of ["=", "+", "-", "@", "\t", " @"]) assert.ok(csv.includes(",'"+p+"值,"));
  for (const p of ["\r", "\n"]) assert.ok(csv.includes(",\"'"+p+"值\","));
  assert.equal(csv.split('"名,\r\n""行"""').length, 17);
});

test("usage_daily handles invalid timezone and missing config without throwing", async t => {
  const cfg = { logDir: await temporaryDirectory(t), timezone: "Invalid/Zone", price: {} };
  const tools = new Map();
  await apply({ config: { read: async () => cfg }, logger: { info() {} }, web: { page() {} },
    tools: { register: (tool: any) => tools.set(tool.name, tool) } } as any);
  const run = () => tools.get("usage_daily").run({}, { id: "a", permission: "ask" });
  const invalid = await run();
  assert.equal(invalid.summary, null);
  assert.match(invalid.text, /Invalid\/Zone/);
  cfg.logDir = "";
  assert.match((await run()).text, /日志目录/);
});

test("provider sums, tied ranks, explicit zero before unknown, no double counted executions", async t => {
  const cfg = { logDir: await temporaryDirectory(t), timezone: "UTC", price: { fast: { input: 0, output: 0 } } };
  for (const id of ["b", "a"]) await log(cfg, id, "20261220-tie", [context, result(10, 1, 0), result(10, 1, 0)]);
  await log(cfg, "x", "20261220-free", [event("context", { provider: "q", model: "other" }), result(100, 1, 0)]);
  const s = await summarize(cfg, 1, now);
  assert.deepEqual([s.executionsTotal, s.rounds, s.input, s.byProvider.reduce((n, r) => n + r.input, 0)], [3, 5, 140, 140]);
  assert.deepEqual(s.topExecutions.map(r => r.cost), [0, 0, null]);
  assert.deepEqual(s.topSessions.map(r => r.cost), [0, 0, null]);
  assert.deepEqual(s.topSessions, (await summarize(cfg, 1, now)).topSessions);
});

test("many models in one hour keep all segments, counts and the shortened legend", async t => {
  const cfg = { logDir: await temporaryDirectory(t), timezone: "UTC", price: {} };
  const events = Array.from({ length: 1000 }, (_, i) => [
    event("context", { provider: "p", model: "m" + i }), result(1, 0, 0),
  ]).flat();
  await log(cfg, "a", "20261220-many", events);
  const summary = await summarize(cfg, 1, now);
  assert.deepEqual([summary.byHour24[10].parts.length, summary.input, summary.executionsTotal], [1000, 1000, 1]);
  const { box } = await dashboard(cfg, async () => ({ json: () => ({ ok: true, summary }) }));
  assert.ok(box.innerHTML.includes('class="legend-more">+992'));
  assert.equal(box.innerHTML.split('class="hour-seg"').length - 1, 2000);
});
