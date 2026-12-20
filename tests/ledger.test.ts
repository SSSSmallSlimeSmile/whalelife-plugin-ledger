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
  return async (path: string) => {
    const url = "/plugins/ledger/" + path;
    let status = 0, headers: Record<string, string> = {}, body = "";
    await pages.get(url.split("?")[0])({ url, method: "GET" }, {
      writeHead(code: number, values: Record<string, string>) { status = code; headers = values; },
      end(data: string) { body = data; },
    });
    assert.equal(status, 200);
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
