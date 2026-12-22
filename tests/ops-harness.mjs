#!/usr/bin/env node
/**
 * Local harness for the ops worker (ops/src/index.js).
 *
 * The app has tests/harness.mjs; this is the same idea for the worker that watches the app. It
 * loads the real file that deploys, gives it a fake D1 that can be told to refuse queries the way
 * the account did on 21 Dec 2026, and a fake fetch that records every outgoing email instead of
 * sending it.
 *
 *   node tests/ops-harness.mjs            all scenarios
 *   node tests/ops-harness.mjs <name>     one scenario, in its own process
 *
 * Each scenario runs in a fresh process on purpose: the worker keeps the time of the first failure
 * in isolate memory, and a test that shares that memory between scenarios proves nothing.
 *
 * What this proves, and nothing else: the failure email is one an hour and not twelve, it goes out
 * while the database is refusing every query, a watcher that cannot write its own row is reported
 * even when the site itself is healthy, and a recovery is emailed once.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import worker from "../ops/src/index.js";

const QUOTA = "D1_ERROR: Your account has exceeded D1's free tier daily row read limit.";
const HOUR = Date.UTC(2026, 11, 21, 15, 0, 0); // 15:00 UTC, the minute the account ran out

function makeDB(mode = {}) {
  const stmt = (sql) => ({
    bind: () => stmt(sql),
    async first() {
      if (mode.readsFail) throw new Error(QUOTA);
      // The last row the watcher left behind, for the recovery that has to be measured from the gap
      // because memory did not survive the outage.
      if (mode.lastWatchMinutesAgo != null && /FROM\s+ops_runs\s+WHERE\s+kind='watch'/i.test(sql)) {
        return { created_at: new Date(Date.now() - mode.lastWatchMinutesAgo * 60000).toISOString() };
      }
      return null;
    },
    async all() {
      if (mode.readsFail) throw new Error(QUOTA);
      return { results: [], success: true, meta: {} };
    },
    async run() {
      if (mode.writesFail) throw new Error(QUOTA);
      if (mode.insertFails && /INSERT\s+INTO\s+ops_runs/i.test(sql)) throw new Error(QUOTA);
      return { success: true, meta: { changes: 1, last_row_id: 1 } };
    },
  });
  return {
    prepare: stmt,
    async batch(stmts) {
      if (mode.writesFail) throw new Error(QUOTA);
      return (stmts || []).map(() => ({ success: true, meta: {} }));
    },
  };
}

function makeHarness(mode = {}) {
  const mail = [];
  const env = {
    DB: makeDB(mode),
    APP_BASE: "https://app.mintkash.test",
    SITE_BASE: "https://mintkash.test",
    ALERT_TO: "owner@mintkash.test",
    ALERT_FROM: "MintKash Ops <ops@mintkash.test>",
    RESEND_API_KEY: "test-key",
  };
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith("https://api.resend.com/")) {
      const body = JSON.parse(opts.body || "{}");
      mail.push({ subject: body.subject || "", text: body.text || "", to: body.to });
      return new Response(JSON.stringify({ id: "mail-" + mail.length }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (u.includes("/api/health")) {
      return new Response(JSON.stringify({ ok: true, commit: "test", branch: "main", db: { ok: true }, counts: { users: 1 } }), { status: 200 });
    }
    return new Response("<html>ok</html>", { status: 200, headers: { "content-type": "text/html" } });
  };
  const ctx = { pending: [], waitUntil(p) { ctx.pending.push(p); }, passThroughOnException() {} };
  // Cloudflare hands scheduledTime to the worker as epoch milliseconds, not a string.
  const fire = async (ms) => {
    await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: ms }, env, ctx);
    while (ctx.pending.length) await ctx.pending.shift();
  };
  const watcherMail = () => mail.filter((m) => /monitoring worker/.test(m.subject));
  return { env, mail, fire, watcherMail, setMode: (m) => { env.DB = makeDB(m); } };
}

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  -> " + detail : ""));
  if (!ok) failures++;
}

const scenarios = {
  // A whole hour of a database that refuses every query: 12 cron fires, one email.
  async quotaHour() {
    const h = makeHarness({ readsFail: true, writesFail: true });
    for (let i = 0; i < 12; i++) await h.fire(HOUR + i * 5 * 60000);
    check("12 failing passes in one hour send exactly 1 email", h.watcherMail().length === 1, h.watcherMail().length + " emails");
    const body = h.watcherMail()[0] ? h.watcherMail()[0].text : "";
    check("the body says what broke", /What broke:/.test(body));
    check("the body says since when", /Since:/.test(body));
    check("the body names the one number", /One number:/.test(body));
    check("the body says what still works", /Still working:/.test(body));
    check("the body says an empty log is not a quiet day", /not a quiet day/.test(body));
  },

  // The site answers, the checks run, only the watcher's own row cannot be written.
  async cannotWrite() {
    const h = makeHarness({ insertFails: true });
    await h.fire(HOUR);
    check("a watcher that cannot write its own row still emails", h.watcherMail().length === 1, h.watcherMail().length + " emails");
    check("and it names that condition", /could not write its own ops_runs row/.test(h.watcherMail()[0] ? h.watcherMail()[0].text : ""));
  },

  // The isolate did not survive the outage: memory is empty and no durable row was ever written.
  // The only record left is the gap in ops_runs, and it still has to produce a recovery line.
  async gapRecovery() {
    const h = makeHarness({ lastWatchMinutesAgo: 65 });
    await h.fire(HOUR + 65 * 60000);
    check("a gap in the log produces a recovery even with empty memory", h.watcherMail().length === 1, h.watcherMail().length + " emails");
    const body = h.watcherMail()[0] ? h.watcherMail()[0].text : "";
    check("and it names the gap as the measurement", /gap before the last ops_runs row/.test(body));
    check("and it carries the length", /Down for: 1h 5m/.test(body), body.split("\n")[1] || "");
  },

  // A failing hour, then the database comes back: exactly one recovery, then silence.
  async recovery() {
    const h = makeHarness({ readsFail: true, writesFail: true });
    for (let i = 0; i < 12; i++) await h.fire(HOUR + i * 5 * 60000);
    const before = h.watcherMail().length;
    h.setMode({});
    await h.fire(HOUR + 65 * 60000);
    const after = h.watcherMail().length;
    check("a healthy pass after a failing hour sends exactly 1 recovery email", after - before === 1, (after - before) + " emails");
    check("the recovery names the length of the outage", /Down for:/.test(h.watcherMail().slice(-1)[0].text));
    await h.fire(HOUR + 70 * 60000);
    check("and does not repeat it on the next healthy pass", h.watcherMail().length === after, (h.watcherMail().length - after) + " extra emails");
  },
};

const name = process.argv[2];
if (name) {
  if (!scenarios[name]) { console.error("unknown scenario: " + name); process.exit(2); }
  await scenarios[name]();
  process.exit(failures ? 1 : 0);
} else {
  const self = fileURLToPath(import.meta.url);
  for (const s of Object.keys(scenarios)) {
    console.log("--- " + s);
    const r = spawnSync(process.execPath, [self, s], { stdio: "inherit", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
    if (r.status !== 0) failures++;
  }
  console.log(failures ? "\n" + failures + " scenario(s) FAILED" : "\nOK: one email an hour while broken, one when it recovers, never a flood.");
  process.exit(failures ? 1 : 0);
}
