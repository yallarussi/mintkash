/**
 * MintKash ops worker — the alerting and reconciliation layer.
 *
 * Two crons:
 *   every 5 minutes  → runWatch(): check the site, the API, the database and the money, email on anything new
 *   06:00 UTC (08:00 Cairo) → runRecon(): compare TheoremReach's conversions for yesterday with what we credited
 *
 * HTTP (all behind ALERT_TOKEN):
 *   GET /status  — current snapshot, no email
 *   GET /recon?date=YYYY-MM-DD&email=1 — reconciliation for one UTC day
 *   GET /run     — run the watch pass now (used by tests and by hand)
 *
 * It reads the same D1 database the app writes. It never writes to the app's tables.
 * Secrets: ALERT_TOKEN, RESEND_API_KEY, TR_API_KEY, TR_SECRET_KEY.
 */

const enc = new TextEncoder();
const WINDOW_MIN = 12;          // events lookback per pass; cron is every 5 minutes
const ALERT_COOLDOWN_MIN = 360; // the same condition is emailed at most every 6 hours
const REFUSAL_WINDOW_MIN = 60;  // the signup caps are counted over an hour, not over one pass
const REFUSAL_ALERT = 25;       // a person mistyping a number twice never gets here; a script does in a minute
const REFUSAL_COOLDOWN_MIN = 60; // one line an hour at most, by design
const CAIRO_OFFSET_H = 2;       // Egypt has had no DST since 2015
const STUCK_PAYOUT_H = 24;
const PAYOUT_WAIT_MIN = 15;     // a request nobody has touched for a quarter of an hour gets its own line

const nowIso = () => new Date().toISOString();
const iso = (ms) => new Date(ms).toISOString();
const ago = (min) => new Date(Date.now() - min * 60000).toISOString();

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 1), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function b64url(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmacB64Url(secret, msg) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}

function cairoDay(offsetDays = 0) {
  const t = Date.now() + CAIRO_OFFSET_H * 3600_000 + offsetDays * 86400_000;
  return new Date(t).toISOString().slice(0, 10);
}
function cairoHour() {
  return (new Date().getUTCHours() + CAIRO_OFFSET_H) % 24;
}

// ------------------------------------------------------------------ schema + state
async function ensureOpsSchema(db) {
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS ops_state(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS ops_runs(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, ok INTEGER, alerts INTEGER, detail TEXT, created_at TEXT NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS ops_recon(day TEXT PRIMARY KEY, tr_conversions INTEGER, our_credits INTEGER, delta INTEGER, revenue_usd REAL, our_cost_egp REAL, ok INTEGER, detail TEXT, created_at TEXT NOT NULL)"),
    // The app creates these too (ensureSchema). Repeated here so the watcher works on a database the
    // app has not served a request from yet, and never loses a whole pass to a missing table.
    db.prepare("CREATE TABLE IF NOT EXISTS tr_events(enc_salt TEXT PRIMARY KEY, kind TEXT, user_id INTEGER, payload TEXT, created_at TEXT NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS tr_orphans(id INTEGER PRIMARY KEY AUTOINCREMENT, transaction_id TEXT, reward INTEGER, partner_id TEXT, payload TEXT, created_at TEXT NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS reversals(id INTEGER PRIMARY KEY AUTOINCREMENT, provider_tx TEXT UNIQUE, user_id INTEGER, amount INTEGER, clawed INTEGER, shortfall INTEGER, created_at TEXT NOT NULL)"),
  ]);
}

async function stateGet(env, key) {
  const row = await env.DB.prepare("SELECT value, updated_at FROM ops_state WHERE key=?").bind(key).first();
  return row || null;
}
async function stateSet(env, key, value) {
  await env.DB.prepare("INSERT INTO ops_state(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
    .bind(key, String(value), nowIso()).run();
}

// ------------------------------------------------------------------ email
async function sendEmail(env, subject, text) {
  if (!env.RESEND_API_KEY) return { sent: false, error: "no_resend_key" };
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.RESEND_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: env.ALERT_FROM || "MintKash Ops <ops@yallarussi.com>",
      to: [env.ALERT_TO || "paselabdallah4@gmail.com"],
      subject: subject.slice(0, 180),
      text,
    }),
  });
  let body = null;
  try { body = await res.json(); } catch (_) {}
  return { sent: res.ok, status: res.status, body };
}

// ------------------------------------------------------------------ TheoremReach reporting
async function trGet(env, path, params) {
  const u = new URL("https://api.theoremreach.com" + path);
  u.searchParams.set("api_key", env.TR_API_KEY || "");
  for (const [k, v] of Object.entries(params || {})) if (v != null && v !== "") u.searchParams.set(k, String(v));
  const unsigned = u.toString();
  const sig = await hmacB64Url(env.TR_SECRET_KEY || "", unsigned);
  const res = await fetch(unsigned + "&hash=" + sig, { headers: { accept: "application/json" } });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch (_) { body = { raw: text.slice(0, 400) }; }
  return { ok: res.ok, status: res.status, body };
}

/** Conversions and revenue TheoremReach recorded for one UTC day, summed over our app. */
async function trDay(env, day) {
  const start = day + "T00:00:00+00:00";
  const end = day + "T23:59:59+00:00";
  const r = await trGet(env, "/api/publishers/v1/reports/rollup_by_source_by_day_by_country", { start_at: start, end_at: end });
  if (!r.ok) return { ok: false, status: r.status, error: typeof r.body === "object" ? JSON.stringify(r.body).slice(0, 300) : String(r.body) };
  const apps = Array.isArray(r.body) ? r.body : (r.body && r.body.data) || [];
  let conversions = 0, revenue = 0, seen = false;
  // An empty array is a real answer: no conversions that day. Only a non-array body is a problem.
  for (const app of apps) {
    if (String(app.id) !== String(env.TR_APP_ID || "26329")) continue;
    seen = true;
    for (const s of app.stats || []) {
      if (String(s.at || "").slice(0, 10) !== day) continue;
      conversions += Number(s.conversions || 0);
      revenue += Number(s.revenue || 0);
    }
  }
  return { ok: true, conversions, revenue, seenApp: seen, apps: apps.length };
}

// ------------------------------------------------------------------ reconciliation
async function recon(env, day, opts = {}) {
  await ensureOpsSchema(env.DB);
  day = day || cairoDay(-1);
  const tr = await trDay(env, day);
  const ours = await env.DB.prepare(
    "SELECT COUNT(*) AS c, COALESCE(SUM(amount),0) AS piasters FROM surveys WHERE provider='theoremreach' AND created_at>=? AND created_at<?"
  ).bind(day + "T00:00:00.000Z", day + "T24:00:00.000Z").first();
  const ourCredits = Number((ours && ours.c) || 0);
  const ourPiasters = Number((ours && ours.piasters) || 0);
  const ourCostEgp = ourPiasters / 100;
  const unmatched = await env.DB.prepare(
    "SELECT COUNT(*) AS c FROM events WHERE name='credit_without_session' AND created_at>=? AND created_at<?"
  ).bind(day + "T00:00:00.000Z", day + "T24:00:00.000Z").first();
  const orphans = await env.DB.prepare(
    "SELECT COUNT(*) AS c FROM tr_orphans WHERE created_at>=? AND created_at<?"
  ).bind(day + "T00:00:00.000Z", day + "T24:00:00.000Z").first();
  const refs = await env.DB.prepare(
    "SELECT (SELECT COUNT(*) FROM events WHERE name='referral_credited' AND created_at>=? AND created_at<?) AS credited, " +
    "(SELECT COUNT(*) FROM events WHERE name='referral_skipped' AND created_at>=? AND created_at<?) AS skipped"
  ).bind(day + "T00:00:00.000Z", day + "T24:00:00.000Z", day + "T00:00:00.000Z", day + "T24:00:00.000Z").first();
  const reversals = await env.DB.prepare(
    "SELECT COUNT(*) AS c, COALESCE(SUM(clawed),0) AS clawed, COALESCE(SUM(shortfall),0) AS shortfall FROM reversals WHERE created_at>=? AND created_at<?"
  ).bind(day + "T00:00:00.000Z", day + "T24:00:00.000Z").first();

  const out = {
    day,
    trOk: tr.ok,
    trError: tr.ok ? null : tr.error,
    trStatus: tr.status,
    trConversions: tr.ok ? tr.conversions : null,
    trRevenueUsd: tr.ok ? Number(tr.revenue.toFixed(4)) : null,
    ourCredits,
    ourCostEgp: Number(ourCostEgp.toFixed(2)),
    delta: tr.ok ? ourCredits - tr.conversions : null,
    creditedWithoutSession: Number((unmatched && unmatched.c) || 0),
    orphans: Number((orphans && orphans.c) || 0),
    referralsCredited: Number((refs && refs.credited) || 0),
    referralsSkipped: Number((refs && refs.skipped) || 0),
    reversals: Number((reversals && reversals.c) || 0),
    reversedClawedEgp: Number((((reversals && reversals.clawed) || 0) / 100).toFixed(2)),
    reversedShortfallEgp: Number((((reversals && reversals.shortfall) || 0) / 100).toFixed(2)),
    ok: false,
  };
  out.ok = tr.ok && out.delta === 0;
  if (!tr.ok) out.problem = "theoremreach_report_unavailable";

  await env.DB.prepare(
    "INSERT INTO ops_recon(day,tr_conversions,our_credits,delta,revenue_usd,our_cost_egp,ok,detail,created_at) VALUES(?,?,?,?,?,?,?,?,?) " +
    "ON CONFLICT(day) DO UPDATE SET tr_conversions=excluded.tr_conversions, our_credits=excluded.our_credits, delta=excluded.delta, revenue_usd=excluded.revenue_usd, our_cost_egp=excluded.our_cost_egp, ok=excluded.ok, detail=excluded.detail, created_at=excluded.created_at"
  ).bind(day, out.trConversions, ourCredits, out.delta, out.trRevenueUsd, out.ourCostEgp, out.ok ? 1 : 0, JSON.stringify(out), nowIso()).run();

  if (opts.email) {
    const subject = out.ok
      ? `[MintKash] reconciliation OK ${day}: ${ourCredits} = ${out.trConversions}`
      : `[MintKash] ALERT reconciliation ${day}: TR ${out.trConversions} vs ours ${ourCredits}`;
    await sendEmail(env, subject, reconText(out));
  }
  return out;
}

function reconText(r) {
  const lines = [];
  lines.push(`MintKash reconciliation for ${r.day} (UTC day).`);
  lines.push("");
  if (!r.trOk) {
    lines.push(`TheoremReach report could not be read (HTTP ${r.trStatus || "?"}): ${r.trError || ""}`);
    lines.push(`Ours: ${r.ourCredits} credited surveys, ${r.ourCostEgp} EGP of points.`);
    lines.push("");
    lines.push("Drill down: publishers.theoremreach.com/exports -> Transactions for the same day.");
    return lines.join("\n");
  }
  lines.push(`TheoremReach conversions: ${r.trConversions}   (revenue $${r.trRevenueUsd})`);
  lines.push(`We credited:              ${r.ourCredits}   (${r.ourCostEgp} EGP of points)`);
  lines.push(`Difference:               ${r.delta > 0 ? "+" : ""}${r.delta}`);
  lines.push("");
  if (r.delta > 0) {
    lines.push("We credited MORE than TheoremReach recorded. Either a duplicate credit, a credit for a");
    lines.push("transaction they reversed, or their report has not settled for this day yet.");
  } else if (r.delta < 0) {
    lines.push("We credited FEWER than TheoremReach recorded: " + Math.abs(r.delta) + " completion(s) a user did");
    lines.push("that we have no credit for. This is the failure that matters. Check the orphan list and the");
    lines.push("postback events for that day before anything else.");
  } else {
    lines.push("No discrepancy.");
  }
  lines.push("");
  lines.push(`Credited without a wall session: ${r.creditedWithoutSession}`);
  lines.push(`Unattributed completions (orphans): ${r.orphans}`);
  lines.push(`Referrals: ${r.referralsCredited} paid, ${r.referralsSkipped} signups carried no usable code`);
  lines.push(`Reversals applied: ${r.reversals} (clawed ${r.reversedClawedEgp} EGP, shortfall ${r.reversedShortfallEgp} EGP)`);
  lines.push("");
  lines.push("Drill down: publishers.theoremreach.com/exports -> Transactions (UTC range) and compare");
  lines.push("transaction ids against our surveys table with scripts/reconcile.mjs --csv.");
  return lines.join("\n");
}

// ------------------------------------------------------------------ the watch pass
// Redirects are followed on purpose: the site 308s /terms to /terms/ and the app 303s / to /signup.
// What matters is where a visitor lands, so the check is the final status, with the final URL kept.
async function fetchCode(url, expect) {
  const started = Date.now();
  try {
    const res = await fetch(url, { redirect: "follow", headers: { "user-agent": "MintKashOps/1.0" } });
    return { url, finalUrl: res.url, status: res.status, ok: expect.includes(res.status), ms: Date.now() - started };
  } catch (err) {
    return { url, status: 0, ok: false, ms: Date.now() - started, error: String((err && err.message) || err) };
  }
}

async function collect(env) {
  const since = ago(WINDOW_MIN);
  const snapshot = { at: nowIso(), checks: {}, alerts: [] };
  const add = (key, severity, title, lines, cooldownMin) => {
    snapshot.alerts.push({ key, severity, title, lines: lines || [], cooldownMin: cooldownMin || null });
  };

  // 1. the public paths and the API
  const paths = [
    ["site_home", env.SITE_BASE + "/", [200]],
    ["site_terms", env.SITE_BASE + "/terms", [200]],
    ["site_privacy", env.SITE_BASE + "/privacy", [200]],
    ["site_app", env.SITE_BASE + "/app/", [200]],
    ["api_root", env.APP_BASE + "/", [200]],
    ["api_signup", env.APP_BASE + "/signup", [200]],
  ];
  const pathResults = await Promise.all(paths.map(([k, u, e]) => fetchCode(u, e).then((r) => [k, r])));
  snapshot.checks.paths = {};
  for (const [k, r] of pathResults) {
    snapshot.checks.paths[k] = r;
    if (!r.ok) add("path:" + k, "critical", `${k} answered ${r.status || "no response"}`, [`${r.url} -> ${r.status || r.error}`, `expected ${paths.find((p) => p[0] === k)[2].join(" or ")}`]);
  }

  // 2. the app's own health endpoint
  let health = null;
  try {
    const res = await fetch(env.APP_BASE + "/api/health", { headers: { "user-agent": "MintKashOps/1.0" } });
    const raw = await res.text();
    try { health = JSON.parse(raw); } catch (_) { health = { raw: raw.slice(0, 300) }; }
    if (!res.ok || !health || !health.ok || !health.db || !health.db.ok) {
      add("health", "critical", "health endpoint is not ok", [
        `HTTP ${res.status} from ${env.APP_BASE}/api/health`,
        `body: ${raw.slice(0, 400)}`,
      ]);
    }
  } catch (err) {
    add("health", "critical", "health endpoint unreachable", [String((err && err.message) || err)]);
  }
  snapshot.checks.health = health;
  if (health && health.commit) {
    const last = await stateGet(env, "last_commit");
    if (!last || last.value !== health.commit) {
      snapshot.checks.deploy = { from: last ? last.value : null, to: health.commit, branch: health.branch };
      await stateSet(env, "last_commit", health.commit);
    }
  }

  // 3. TheoremReach postbacks that failed the hash, and completions we could not place
  const posts = await env.DB.prepare(
    "SELECT id, meta, created_at FROM events WHERE name='tr_postback' AND created_at>=? ORDER BY id DESC LIMIT 300"
  ).bind(since).all();
  const bad = [];
  let realBad = 0;
  for (const row of posts.results || []) {
    let m = {};
    try { m = JSON.parse(row.meta || "{}"); } catch (_) {}
    if (m.hash_ok === false) {
      bad.push({ id: row.id, tx: m.transaction_id || null, variant: m.hash_variant, at: row.created_at });
      if (m.transaction_id) {
        const s = await env.DB.prepare("SELECT transaction_id FROM tr_sessions WHERE transaction_id=?").bind(m.transaction_id).first();
        if (s) realBad += 1;
      }
    }
  }
  snapshot.checks.badHash = { count: bad.length, withKnownSession: realBad, sample: bad.slice(0, 5) };
  if (realBad > 0) {
    add("badhash_real", "critical", "a real completion was rejected on its hash", [
      `${realBad} postback(s) in the last ${WINDOW_MIN} minutes had a valid transaction_id but a hash we rejected.`,
      "Those users did the work. Check TR_SECRET_KEY and the secondary key on the app in the publisher dashboard.",
      ...bad.slice(0, 5).map((b) => `  tx ${b.tx} at ${b.at} (${b.variant})`),
    ]);
  } else if (bad.length >= 5) {
    add("badhash_spike", "warning", `${bad.length} postbacks failed the hash check`, [
      `Last ${WINDOW_MIN} minutes. No transaction_id matched a wall session, so this looks like probing rather than lost credit.`,
      ...bad.slice(0, 5).map((b) => `  at ${b.at} variant ${b.variant}`),
    ]);
  }

  // 4. errors the app recorded itself
  const errs = await env.DB.prepare(
    "SELECT name, COUNT(*) AS c FROM events WHERE name IN ('server_error','credit_error','referral_error','db_error') AND created_at>=? GROUP BY name"
  ).bind(since).all();
  const errRows = errs.results || [];
  snapshot.checks.errors = errRows;
  if (errRows.length) {
    const total = errRows.reduce((n, r) => n + Number(r.c), 0);
    const sample = await env.DB.prepare(
      "SELECT name, user_id, meta, created_at FROM events WHERE name IN ('server_error','credit_error','referral_error','db_error') AND created_at>=? ORDER BY id DESC LIMIT 5"
    ).bind(since).all();
    add("app_errors", "critical", `${total} application error(s) in ${WINDOW_MIN} minutes`, [
      errRows.map((r) => `${r.name}: ${r.c}`).join(", "),
      ...(sample.results || []).map((r) => `  ${r.name} user ${r.user_id || "-"} ${String(r.meta).slice(0, 200)} at ${r.created_at}`),
    ]);
  }

  // 5. HTTP status spikes on the API
  const http = await env.DB.prepare(
    "SELECT name, meta, created_at FROM events WHERE name='http_error' AND created_at>=? ORDER BY id DESC LIMIT 500"
  ).bind(since).all();
  const byStatus = {};
  const byPath = {};
  for (const row of http.results || []) {
    let m = {};
    try { m = JSON.parse(row.meta || "{}"); } catch (_) {}
    const st = Number(m.status || 0);
    byStatus[st] = (byStatus[st] || 0) + 1;
    if (st >= 500 || (st >= 400 && st !== 401)) byPath[m.path || "?"] = (byPath[m.path || "?"] || 0) + 1;
  }
  const five = Object.entries(byStatus).filter(([s]) => Number(s) >= 500).reduce((n, [, c]) => n + c, 0);
  const four = Object.entries(byStatus).filter(([s]) => Number(s) >= 400 && Number(s) < 500 && Number(s) !== 401).reduce((n, [, c]) => n + c, 0);
  snapshot.checks.http = { byStatus, topPaths: byPath };
  if (five > 0) {
    add("http_5xx", "critical", `${five} server error(s) on the API in ${WINDOW_MIN} minutes`, [
      Object.entries(byPath).map(([p, c]) => `${p}: ${c}`).join(", "),
    ]);
  }
  if (four >= 20) {
    add("http_4xx", "warning", `${four} client errors on the API in ${WINDOW_MIN} minutes`, [
      Object.entries(byPath).slice(0, 8).map(([p, c]) => `${p}: ${c}`).join(", "),
    ]);
  }

  // 6. payouts
  const stuck = await env.DB.prepare(
    "SELECT id, user_id, amount, method, status, created_at FROM withdrawals WHERE status IN ('requested','pending') AND created_at < ? ORDER BY created_at ASC LIMIT 20"
  ).bind(ago(STUCK_PAYOUT_H * 60)).all();
  const stuckRows = stuck.results || [];
  snapshot.checks.stuckPayouts = stuckRows;
  for (const w of stuckRows) {
    add(`payout_stuck:${w.id}`, "critical", `payout #${w.id} has been waiting over ${STUCK_PAYOUT_H}h`, [
      `${(w.amount / 100).toFixed(2)} EGP by ${w.method} to user ${w.user_id}, requested ${w.created_at}`,
      "Approve or fail it in /admin, or the user waits with no answer.",
    ]);
  }
  // Fifteen minutes is the first knock, not the escalation: with payouts open, a request that nobody
  // has looked at is a person wondering whether they have been robbed. The 24-hour critical below is
  // the escalation, and a request past 24 hours is in both lists.
  const waiting = await env.DB.prepare(
    "SELECT id, user_id, amount, method, created_at FROM withdrawals WHERE status='requested' AND created_at < ? ORDER BY created_at ASC LIMIT 20"
  ).bind(ago(PAYOUT_WAIT_MIN)).all();
  snapshot.checks.payoutsWaiting = waiting.results || [];
  for (const w of waiting.results || []) {
    const mins = Math.round((Date.now() - Date.parse(w.created_at)) / 60000);
    add(`payout_waiting:${w.id}`, "critical", `WITHDRAWAL REQUEST #${w.id} — ${(w.amount / 100).toFixed(2)} EGP by ${w.method}, waiting ${mins} min`, [
      `${(w.amount / 100).toFixed(2)} EGP by ${w.method} to user ${w.user_id}, requested ${w.created_at}`,
      "Nobody has paid or failed it yet. Pay it in /admin and record the transfer reference, or fail it with a reason.",
    ]);
  }

  const failed = await env.DB.prepare(
    "SELECT id, user_id, amount, method, fail_reason, created_at FROM withdrawals WHERE status='failed' AND decided_at>=? ORDER BY id DESC LIMIT 10"
  ).bind(since).all();
  snapshot.checks.failedPayouts = failed.results || [];
  for (const w of failed.results || []) {
    add(`payout_failed:${w.id}`, "warning", `payout #${w.id} failed`, [
      `${(w.amount / 100).toFixed(2)} EGP by ${w.method} to user ${w.user_id}: ${w.fail_reason || "no reason recorded"}`,
    ]);
  }

  // 7. completions we could not attribute, and reversals that went short
  const orphans = await env.DB.prepare(
    "SELECT id, transaction_id, reward, created_at FROM tr_orphans WHERE created_at>=? ORDER BY id DESC LIMIT 10"
  ).bind(since).all();
  for (const o of orphans.results || []) {
    add(`orphan:${o.id}`, "critical", `completion ${o.transaction_id} credited to nobody`, [
      `${o.reward} points from TheoremReach with no user we could identify, at ${o.created_at}.`,
      "Find the user in the TR dashboard (USERS) and credit them by hand, then close the row.",
    ]);
  }
  const shortRev = await env.DB.prepare(
    "SELECT provider_tx, user_id, amount, clawed, shortfall, created_at FROM reversals WHERE shortfall>0 AND created_at>=? LIMIT 10"
  ).bind(since).all();
  for (const r of shortRev.results || []) {
    add(`reversal_short:${r.provider_tx}`, "warning", `reversal on ${r.provider_tx} could not be taken in full`, [
      `user ${r.user_id}: owed ${(r.amount / 100).toFixed(2)} EGP, clawed ${(r.clawed / 100).toFixed(2)}, short ${(r.shortfall / 100).toFixed(2)}.`,
      "The account is flagged and the balance stopped at zero. Decide whether to pursue it.",
    ]);
  }

  // 7b. the watcher itself going quiet. Everything else here assumes this code is running; if it has
  // not completed a pass in 24 hours, nothing else in this file would ever tell you.
  const lastRun = await env.DB.prepare(
    "SELECT created_at FROM ops_runs WHERE kind='watch' ORDER BY id DESC LIMIT 1"
  ).first();
  const silentHours = lastRun ? (Date.now() - Date.parse(lastRun.created_at)) / 3600000 : 999;
  snapshot.checks.watcherSilenceHours = Math.round(silentHours * 10) / 10;
  if (silentHours >= 24) {
    add("watcher_silent", "critical", `the watcher has not completed a pass in ${Math.round(silentHours)} hours`, [
      lastRun ? `Last completed pass: ${lastRun.created_at}.` : "No completed pass is recorded at all.",
      "Cron runs every 5 minutes. Check the Worker's triggers and its last deployment.",
    ]);
  }

  // 8. the daily reconciliation itself must have run
  if (cairoHour() >= 10) {
    const day = cairoDay(-1);
    const row = await env.DB.prepare("SELECT day FROM ops_recon WHERE day=?").bind(day).first();
    if (!row) {
      add("recon_missing", "critical", `no reconciliation for ${day}`, [
        `It should have run at 06:00 UTC. Check the worker's cron history and the TR reporting credentials.`,
      ]);
    }
  }

  // 9. the signup caps firing. A 429 on signup is the caps working, so it is not an error and it does
  // not read as one in the 4xx count. What matters is a burst: a person who mistypes their number twice
  // never reaches the threshold, a script does in a minute, and this is the only thing that would say so.
  const refusals = await env.DB.prepare(
    "SELECT meta, created_at FROM events WHERE name='code_refused' AND created_at>=? ORDER BY id DESC LIMIT 1000"
  ).bind(ago(REFUSAL_WINDOW_MIN)).all();
  const byReason = { account_cap: 0, ip_cap: 0 };
  const nets = new Set();
  for (const row of refusals.results || []) {
    let m = {};
    try { m = JSON.parse(row.meta || "{}"); } catch (_) {}
    if (m.reason && byReason[m.reason] !== undefined) byReason[m.reason] += 1;
    if (m.ip) nets.add(m.ip);
  }
  const refused = byReason.account_cap + byReason.ip_cap;
  snapshot.checks.codeRefused = { total: refused, byReason, networks: nets.size, windowMinutes: REFUSAL_WINDOW_MIN };
  if (refused >= REFUSAL_ALERT) {
    add("code_refused_burst", "warning", `${refused} signup code refusals in the last hour`, [
      `Per account: ${byReason.account_cap}, per network: ${byReason.ip_cap}, from ${nets.size} network(s).`,
      "The caps are doing their job, so this is not an outage. This many in an hour is a script, not a person.",
      "Leave the caps alone unless the traffic turns out to be real users, then raise CODE_PER_ACCOUNT_HOUR / CODE_PER_IP_HOUR.",
    ], REFUSAL_COOLDOWN_MIN);
  }

  snapshot.checks.counts = await env.DB.prepare(
    "SELECT (SELECT COUNT(*) FROM users WHERE COALESCE(status,'active')<>'qa') AS users, " +
    "(SELECT COUNT(*) FROM surveys) AS surveys, " +
    "(SELECT COUNT(*) FROM withdrawals WHERE status IN ('requested','pending')) AS openPayouts, " +
    "(SELECT COALESCE(SUM(delta),0) FROM ledger) AS outstandingPiasters"
  ).first();

  return snapshot;
}

async function runWatch(env, opts = {}) {
  await ensureOpsSchema(env.DB);
  const snap = await collect(env);
  const fresh = [];
  for (const a of snap.alerts) {
    const prev = await stateGet(env, "alert:" + a.key);
    const cooldownMin = a.cooldownMin || ALERT_COOLDOWN_MIN;
    const recent = prev && Date.now() - new Date(prev.updated_at).getTime() < cooldownMin * 60000;
    if (recent && !opts.force) continue;
    fresh.push(a);
  }
  let email = null;
  if (fresh.length) {
    // One condition, one line: the subject IS the alert, so the amount is visible without opening it.
    const subject = fresh.length === 1
      ? `[MintKash] ${fresh[0].title}`
      : `[MintKash] ${fresh.length} alerts: ${fresh[0].title}`;
    const lines = [];
    for (const a of fresh) {
      lines.push(`[${a.severity.toUpperCase()}] ${a.title}`);
      for (const l of a.lines) lines.push(`    ${l}`);
      lines.push("");
    }
    lines.push(`Raised ${nowIso()}.`);
    lines.push(`Counts: ${JSON.stringify(snap.checks.counts)}`);
    lines.push(`Health: ${JSON.stringify(snap.checks.health)}`);
    lines.push("");
    lines.push("This is the monitoring worker. It emails once per condition per 6 hours, except the signup-refusal line, which is at most once an hour.");
    email = await sendEmail(env, subject, lines.join("\n"));
    // Only start the cooldown once the mail actually went out. A broken alert channel must not look
    // like a delivered alert, or the next 6 hours are silent.
    if (email && email.sent) {
      for (const a of fresh) await stateSet(env, "alert:" + a.key, nowIso());
    }
  }
  const delivered = !fresh.length || (email && email.sent);
  // How long has the log been empty? This is the only record that survives an isolate: when the
  // database was the thing refusing queries, nothing could be written, and memory dies with the
  // isolate. The gap in ops_runs cannot be lost the same way - it is still there when the database
  // comes back, which is exactly when the recovery line has to be sent.
  let gapMinutes = 0;
  try {
    const last = await env.DB.prepare("SELECT created_at FROM ops_runs WHERE kind='watch' ORDER BY id DESC LIMIT 1").first();
    if (last && last.created_at) gapMinutes = Math.max(0, Math.round((Date.now() - new Date(last.created_at).getTime()) / 60000));
  } catch (_) { /* nothing to measure: the pass will report its own failure below */ }
  let logged = true;
  try {
    await env.DB.prepare("INSERT INTO ops_runs(kind,ok,alerts,detail,created_at) VALUES('watch',?,?,?,?)")
      .bind(delivered ? 1 : 0, fresh.length, JSON.stringify({ keys: fresh.map((a) => a.key), email }).slice(0, 2000), nowIso()).run();
  } catch (err) {
    // The pass ran and the checks answered, but the watcher cannot leave a record. That is its own
    // condition, not a quiet day: an empty log with no line saying why is the worst possible state,
    // because it looks exactly like a site with nothing wrong.
    logged = false;
    await watcherFailed(env, err, opts.event, "the watcher ran but could not write its own ops_runs row");
  }
  return { at: snap.at, alerts: fresh.map((a) => a.key), snapshot: snap, email, logged, gapMinutes };
}

// ------------------------------------------------------------------ the watcher's own health
// On 21 Dec 2026 the D1 account hit its daily row-read ceiling at 15:00 UTC. Every query on the
// account was refused until midnight, this worker could not write its own ops_runs row for 520
// minutes, and it sent 28 "monitoring worker failed" emails between 15:25 and 23:55 - 25 of them
// five minutes apart, at night, to an inbox nobody was reading. Detection worked. Delivery did not:
// a flood is the same as silence, because a person learns to skip it, and the skip is what they
// remember.
//
// The gate is the clock, not storage. The cron fires every five minutes, so only the :00 pass may
// email: one an hour, and it keeps working while the database is the broken part - which is exactly
// when a cooldown written to ops_state could not be written at all.
const FAILURE_EMAIL_MINUTE = 5;
let failureSinceIso = "";   // isolate memory: all that is left when the database is the failure

function cronMinute(event) {
  const at = event && event.scheduledTime ? new Date(event.scheduledTime) : new Date();
  return at.getUTCMinutes();
}

function humanFor(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return m + " minutes";
  const h = Math.floor(m / 60), r = m % 60;
  return r ? h + "h " + r + "m" : h + "h";
}

/** Record that the watcher itself failed, and email about it at most once an hour. */
async function watcherFailed(env, err, event, what) {
  const at = new Date((event && event.scheduledTime) || Date.now());
  const detail = String((err && (err.stack || err.message)) || err || "unknown error").slice(0, 1200);
  if (!failureSinceIso) failureSinceIso = at.toISOString();
  let since = failureSinceIso;
  // The durable row is better when it can be written, because it survives this isolate. When the
  // database is what is refusing queries there is nothing to write to, and memory is the record.
  try {
    const row = await stateGet(env, "watcher_failed_at");
    if (row && row.value) since = row.value;
    else await stateSet(env, "watcher_failed_at", since);
  } catch (_) { /* expected: the database is the thing that is down */ }
  if (cronMinute(event) >= FAILURE_EMAIL_MINUTE) return { sent: false, gated: true, since };

  const body = [
    "What broke: " + what + ".",
    "Since: " + since + (at.getTime() - new Date(since).getTime() < 60000 ? " (first failure)" : " (" + humanFor(at.getTime() - new Date(since).getTime()) + " as of this message)") + ".",
    "One number: " + detail.split("\n")[0].slice(0, 200),
    "Still working: this email path, and every check that does not need the database.",
    "An empty ops_runs log is not a quiet day - the watcher could not write its own row, so there is no record to leave behind.",
    "",
    "Detail:",
    detail,
  ].join("\n");
  return sendEmail(env, "[MintKash] the monitoring worker cannot run", body);
}

/** One email when the watcher runs again, saying how long it was out. */
async function watcherRecovered(env, event, gapMinutes = 0) {
  const at = new Date((event && event.scheduledTime) || Date.now());
  let since = "";
  try {
    const row = await stateGet(env, "watcher_failed_at");
    if (row && row.value) { since = row.value; await stateSet(env, "watcher_failed_at", ""); }
  } catch (_) { /* the row is unreachable: memory below is the record */ }
  // A row that was never written is as good as a throw: during a database outage there was nothing
  // to write to, and the isolate's memory is the only account of how long this lasted.
  if (!since) since = failureSinceIso;
  // Memory is empty and the durable row was never written - which is what a database outage leaves
  // behind. The gap in ops_runs is the record that survived it: if the last watch row is old, the
  // watcher was down for that long, and saying so is the whole point of this email.
  const GAP_MINUTES = 20;
  let fromGap = false;
  if (!since && gapMinutes >= GAP_MINUTES) {
    since = new Date(at.getTime() - gapMinutes * 60000).toISOString();
    fromGap = true;
  }
  if (!since) return { sent: false };
  failureSinceIso = "";
  const mins = Math.max(0, Math.round((at.getTime() - new Date(since).getTime()) / 60000));
  const body = [
    "What: the monitoring worker is running again.",
    "Down for: " + humanFor(mins * 60000) + ", from " + since + " to " + at.toISOString() + ".",
    "One number: " + mins + " minutes without a check - anything that broke inside that window was not seen.",
    fromGap
      ? "How this was measured: the watcher could not write its own row while it was down, so this comes from the gap before the last ops_runs row rather than from a note it left."
      : "How this was measured: from the failure it recorded before it stopped.",
    "Still working: everything it checks, now.",
  ].join("\n");
  return sendEmail(env, "[MintKash] the monitoring worker is back after " + humanFor(mins * 60000), body);
}

// ------------------------------------------------------------------ http
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") return json({ ok: true });
    const token = request.headers.get("X-Ops-Token") || url.searchParams.get("token") || "";
    if (!env.ALERT_TOKEN || token !== env.ALERT_TOKEN) return json({ error: "unauthorized" }, 401);
    try {
      // A compact block a person can read in a morning summary: one line per condition firing now,
      // critical first. Empty body when nothing is firing, so a caller can drop the section.
      if (url.pathname === "/alerts") {
        const snap = await collect(env);
        const order = { critical: 0, warning: 1 };
        const list = snap.alerts.slice().sort((a, b) => (order[a.severity] ?? 2) - (order[b.severity] ?? 2));
        const headers = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" };
        if (!list.length) return new Response("", { status: 200, headers });
        const lines = list.map((a) => `[${a.severity.toUpperCase()}] ${a.title}${a.lines.length ? " — " + a.lines[0] : ""}`);
        return new Response(`MintKash alerts as of ${snap.at}\n` + lines.join("\n") + "\n", { status: 200, headers });
      }
      if (url.pathname === "/status") {
        const snap = await collect(env);
        const recon7 = await env.DB.prepare("SELECT day, tr_conversions, our_credits, delta, revenue_usd, our_cost_egp, ok, created_at FROM ops_recon ORDER BY day DESC LIMIT 7").all();
        return json({ ...snap, recon: recon7.results || [] });
      }
      if (url.pathname === "/recon") {
        return json(await recon(env, url.searchParams.get("date"), { email: url.searchParams.get("email") === "1" }));
      }
      if (url.pathname === "/run") {
        return json(await runWatch(env, { force: url.searchParams.get("force") === "1" }));
      }
      return json({ error: "not_found" }, 404);
    } catch (err) {
      return json({ error: "ops_error", detail: String((err && err.message) || err) }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    const isRecon = event.cron === "0 6 * * *";
    ctx.waitUntil((async () => {
      try {
        if (isRecon) {
          const r = await recon(env, cairoDay(-1), { email: true });
          await env.DB.prepare("INSERT INTO ops_runs(kind,ok,alerts,detail,created_at) VALUES('recon',?,0,?,?)")
            .bind(r.ok ? 1 : 0, JSON.stringify(r).slice(0, 4000), nowIso()).run();
        } else {
          const pass = await runWatch(env, { event });
          // A pass that finishes and leaves its row behind is the only evidence that the outage is
          // over. A pass that could not write its row is still broken, so it gets no recovery line:
          // "back" and "still cannot record itself" in the same minute is how a reader stops
          // believing both.
          if (pass && pass.logged === false) return;
          await watcherRecovered(env, event, pass ? pass.gapMinutes : 0);
          return;
        }
        await watcherRecovered(env, event);
      } catch (err) {
        await watcherFailed(env, err, event, "the monitoring worker threw before it finished a pass");
      }
    })());
  },
};
