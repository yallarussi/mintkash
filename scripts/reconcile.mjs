#!/usr/bin/env node
/**
 * MintKash daily reconciliation.
 *
 * Compares what TheoremReach recorded for a UTC day with what we credited, and prints the
 * discrepancy. Exits 1 when they disagree, so a cron job or a person sees it as a failure.
 *
 *   node scripts/reconcile.mjs --date 2026-12-19                 (asks the ops worker)
 *   node scripts/reconcile.mjs --direct --date 2026-12-19        (talks to D1 and TheoremReach itself)
 *   node scripts/reconcile.mjs --csv transactions.csv --date 2026-12-19   (per-transaction drill-down)
 *
 * Worker mode needs: OPS_URL, OPS_TOKEN
 * Direct mode needs: CF_API_TOKEN, CF_ACCOUNT_ID, CF_D1_ID, TR_API_KEY, TR_SECRET_KEY
 */
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
function arg(name, fallback = null) {
  const i = args.indexOf("--" + name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : fallback;
}
const has = (name) => args.includes("--" + name);

const CAIRO_OFFSET_H = 2;
function defaultDay() {
  const t = Date.now() + CAIRO_OFFSET_H * 3600_000 - 86400_000;
  return new Date(t).toISOString().slice(0, 10);
}
const DAY = arg("date", defaultDay());
const APP_ID = arg("app", process.env.TR_APP_ID || "26329");

function egp(piasters) { return (Number(piasters || 0) / 100).toFixed(2); }

// ------------------------------------------------------------------ worker mode
async function fromWorker() {
  const base = (process.env.OPS_URL || "").replace(/\/+$/, "");
  const token = process.env.OPS_TOKEN || "";
  if (!base || !token) throw new Error("worker mode needs OPS_URL and OPS_TOKEN (or pass --direct)");
  const res = await fetch(`${base}/recon?date=${DAY}`, { headers: { "X-Ops-Token": token } });
  if (!res.ok) throw new Error(`ops worker answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

// ------------------------------------------------------------------ direct mode
async function d1(sql, params = []) {
  const account = process.env.CF_ACCOUNT_ID;
  const db = process.env.CF_D1_ID;
  const token = process.env.CF_API_TOKEN;
  if (!account || !db || !token) throw new Error("direct mode needs CF_API_TOKEN, CF_ACCOUNT_ID and CF_D1_ID");
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${db}/query`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sql, params }),
  });
  const j = await res.json();
  if (!j.success) throw new Error("D1 query failed: " + JSON.stringify(j.errors));
  return (j.result && j.result[0] && j.result[0].results) || [];
}

async function trDay(day) {
  const apiKey = process.env.TR_API_KEY;
  const secret = process.env.TR_SECRET_KEY;
  if (!apiKey || !secret) throw new Error("direct mode needs TR_API_KEY and TR_SECRET_KEY");
  const u = new URL("https://api.theoremreach.com/api/publishers/v1/reports/rollup_by_source_by_day_by_country");
  u.searchParams.set("api_key", apiKey);
  u.searchParams.set("start_at", day + "T00:00:00+00:00");
  u.searchParams.set("end_at", day + "T23:59:59+00:00");
  const unsigned = u.toString();
  const sig = createHmac("sha1", secret).update(unsigned).digest("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const res = await fetch(unsigned + "&hash=" + sig, { headers: { accept: "application/json" } });
  const text = await res.text();
  if (!res.ok) throw new Error(`TheoremReach report answered ${res.status}: ${text.slice(0, 300)}`);
  const apps = JSON.parse(text);
  let conversions = 0, revenue = 0;
  for (const app of Array.isArray(apps) ? apps : []) {
    if (String(app.id) !== String(APP_ID)) continue;
    for (const s of app.stats || []) {
      if (String(s.at || "").slice(0, 10) !== day) continue;
      conversions += Number(s.conversions || 0);
      revenue += Number(s.revenue || 0);
    }
  }
  return { conversions, revenue };
}

async function direct() {
  const tr = await trDay(DAY);
  const ours = await d1(
    "SELECT COUNT(*) AS c, COALESCE(SUM(amount),0) AS piasters FROM surveys WHERE provider='theoremreach' AND created_at>=? AND created_at<?",
    [DAY + "T00:00:00.000Z", DAY + "T24:00:00.000Z"]
  );
  const unmatched = await d1("SELECT COUNT(*) AS c FROM events WHERE name='credit_without_session' AND created_at>=? AND created_at<?",
    [DAY + "T00:00:00.000Z", DAY + "T24:00:00.000Z"]);
  const orphans = await d1("SELECT COUNT(*) AS c FROM tr_orphans WHERE created_at>=? AND created_at<?",
    [DAY + "T00:00:00.000Z", DAY + "T24:00:00.000Z"]);
  const rev = await d1("SELECT COUNT(*) AS c, COALESCE(SUM(clawed),0) AS clawed, COALESCE(SUM(shortfall),0) AS shortfall FROM reversals WHERE created_at>=? AND created_at<?",
    [DAY + "T00:00:00.000Z", DAY + "T24:00:00.000Z"]);
  const refs = await d1("SELECT (SELECT COUNT(*) FROM events WHERE name='referral_credited' AND created_at>=? AND created_at<?) AS credited, (SELECT COUNT(*) FROM events WHERE name='referral_skipped' AND created_at>=? AND created_at<?) AS skipped",
    [DAY + "T00:00:00.000Z", DAY + "T24:00:00.000Z", DAY + "T00:00:00.000Z", DAY + "T24:00:00.000Z"]);
  const ourCredits = Number(ours[0].c || 0);
  return {
    day: DAY,
    trOk: true,
    trConversions: tr.conversions,
    trRevenueUsd: Number(tr.revenue.toFixed(4)),
    ourCredits,
    ourCostEgp: Number(egp(ours[0].piasters)),
    delta: ourCredits - tr.conversions,
    creditedWithoutSession: Number(unmatched[0].c || 0),
    orphans: Number(orphans[0].c || 0),
    referralsCredited: Number(refs[0].credited || 0),
    referralsSkipped: Number(refs[0].skipped || 0),
    reversals: Number(rev[0].c || 0),
    reversedClawedEgp: Number(egp(rev[0].clawed)),
    reversedShortfallEgp: Number(egp(rev[0].shortfall)),
    ok: ourCredits === tr.conversions,
  };
}

// ------------------------------------------------------------------ csv drill-down
function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return { header: [], rows: [] };
  const split = (line) => {
    const out = [];
    let cur = "", q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q;
      } else if (ch === "," && !q) { out.push(cur); cur = ""; }
      else cur += ch;
    }
    out.push(cur);
    return out.map((s) => s.trim());
  };
  const header = split(lines[0]);
  return { header, rows: lines.slice(1).map(split) };
}

async function csvDrill(file) {
  const { header, rows } = parseCsv(readFileSync(file, "utf8"));
  const lower = header.map((h) => h.toLowerCase());
  const txCol = lower.findIndex((h) => /transaction|trans_id|conversion/.test(h));
  if (txCol < 0) {
    console.log("Could not find a transaction id column. Columns in this file:");
    header.forEach((h, i) => console.log(`  ${i}: ${h}`));
    console.log("\nOpen one row and tell the script which column holds the transaction id, or rename the header.");
    return 2;
  }
  const txIds = rows.map((r) => (r[txCol] || "").trim()).filter(Boolean);
  console.log(`TheoremReach CSV: ${txIds.length} transaction(s), id column "${header[txCol]}"`);
  const found = [];
  for (let i = 0; i < txIds.length; i += 40) {
    const chunk = txIds.slice(i, i + 40);
    const placeholders = chunk.map(() => "?").join(",");
    const got = await d1(`SELECT provider_tx FROM surveys WHERE provider_tx IN (${placeholders})`, chunk);
    for (const row of got) found.push(row.provider_tx);
  }
  const credited = new Set(found);
  const missing = txIds.filter((id) => !credited.has(id));
  console.log(`  credited by us: ${credited.size}`);
  console.log(`  in their report but not credited: ${missing.length}`);
  missing.slice(0, 40).forEach((id) => console.log(`    MISSING  ${id}`));
  if (missing.length > 40) console.log(`    ... and ${missing.length - 40} more`);

  const dayRows = await d1(
    "SELECT provider_tx, user_id, amount, created_at FROM surveys WHERE provider='theoremreach' AND created_at>=? AND created_at<?",
    [DAY + "T00:00:00.000Z", DAY + "T24:00:00.000Z"]
  );
  const theirs = new Set(txIds);
  const extra = dayRows.filter((r) => !theirs.has(r.provider_tx));
  console.log(`  credited by us on ${DAY} with no row in their report: ${extra.length}`);
  extra.slice(0, 40).forEach((r) => console.log(`    EXTRA    ${r.provider_tx} user ${r.user_id} ${egp(r.amount)} EGP at ${r.created_at}`));
  return missing.length ? 1 : 0;
}

// ------------------------------------------------------------------ main
function print(r) {
  console.log(`MintKash reconciliation for ${r.day} (UTC day)\n`);
  if (!r.trOk) {
    console.log(`TheoremReach report could not be read (HTTP ${r.trStatus || "?"}): ${r.trError || ""}`);
  } else {
    console.log(`TheoremReach conversions : ${r.trConversions}   (revenue $${r.trRevenueUsd})`);
  }
  console.log(`We credited              : ${r.ourCredits}   (${r.ourCostEgp} EGP of points)`);
  console.log(`Difference               : ${r.delta == null ? "?" : (r.delta > 0 ? "+" : "") + r.delta}`);
  console.log(`Credited without a session: ${r.creditedWithoutSession}`);
  console.log(`Orphans (credited to nobody): ${r.orphans}`);
  console.log(`Referrals                : ${r.referralsCredited} paid, ${r.referralsSkipped} signups carried no usable code`);
  console.log(`Reversals applied        : ${r.reversals} (clawed ${r.reversedClawedEgp} EGP, shortfall ${r.reversedShortfallEgp} EGP)`);
  console.log("");
  if (r.ok) {
    console.log("OK: their count and ours agree.");
  } else if (r.delta < 0) {
    console.log(`MISMATCH: ${Math.abs(r.delta)} completion(s) users did that we have no credit for.`);
    console.log("Drill down: publishers.theoremreach.com/exports -> Transactions for this day, then");
    console.log(`  node scripts/reconcile.mjs --csv <file> --date ${r.day} --direct`);
  } else if (r.delta > 0) {
    console.log(`MISMATCH: we credited ${r.delta} more than they recorded. Duplicate credit, a reversal, or a report that has not settled.`);
  } else {
    console.log("MISMATCH: their report could not be read.");
  }
}

const code = await (async () => {
  if (arg("csv")) return csvDrill(arg("csv"));
  const r = has("direct") ? await direct() : await fromWorker();
  print(r);
  return r.ok ? 0 : 1;
})().catch((err) => {
  console.error("reconcile failed:", err && err.message ? err.message : err);
  return 2;
});

process.exit(code);
