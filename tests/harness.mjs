#!/usr/bin/env node
/**
 * Local, in-process harness for the MintKash worker.
 *
 * It loads `_worker.js` (the real file that deploys) into Node and gives it a temporary SQLite
 * database through `node:sqlite`, shaped like a D1 binding: prepare/bind/first/all/run/batch.
 * Nothing here reaches the network, Cloudflare, staging or production. The database is a file in
 * the OS temp directory that the caller deletes, so no test row can ever land in a real one.
 *
 * Why this exists: the guards these tests prove (a forged completion, a second account on the same
 * device, a payout that skips review) are refusals. A refusal test has to be able to do the wrong
 * thing and watch it fail. Doing that against staging needs a D1 token the project does not have,
 * and doing it against production is forbidden. So the worker runs here instead.
 *
 * Usage:  import { makeEnv, call, signup, verify, asUser } from "./harness.mjs";
 */
import { DatabaseSync } from "node:sqlite";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import worker from "../_worker.js";

const norm = (v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);

class Stmt {
  constructor(db, sql, params = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }
  bind(...params) {
    return new Stmt(this.db, this.sql, params.map(norm));
  }
  _stmt() {
    return this.db.raw.prepare(this.sql);
  }
  async first() {
    const row = this._stmt().get(...this.params);
    return row === undefined ? null : row;
  }
  async all() {
    return { results: this._stmt().all(...this.params), success: true, meta: {} };
  }
  async run() {
    const r = this._stmt().run(...this.params);
    return {
      success: true,
      meta: { last_row_id: Number(r.lastInsertRowid || 0), changes: Number(r.changes || 0), duration: 0 },
    };
  }
}

class DB {
  constructor(file) {
    this.raw = new DatabaseSync(file);
    this.raw.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=OFF;");
  }
  prepare(sql) {
    return new Stmt(this, sql);
  }
  /** D1 batch: one transaction, every statement in order, one result each. */
  async batch(stmts) {
    const out = [];
    this.raw.exec("BEGIN");
    try {
      for (const s of stmts) out.push(await s.run());
      this.raw.exec("COMMIT");
    } catch (err) {
      try { this.raw.exec("ROLLBACK"); } catch (_) {}
      throw err;
    }
    return out;
  }
  async exec(sql) {
    this.raw.exec(sql);
    return { count: 0, duration: 0 };
  }
  close() {
    try { this.raw.close(); } catch (_) {}
  }
}

export function makeEnv(overrides = {}) {
  // The worker caches "schema already created" per isolate. Each test environment is its own
  // database, so the cache has to start empty or the second database would be created without tables.
  globalThis.__mkSchemaV = undefined;
  const dir = mkdtempSync(join(tmpdir(), "mk-guards-"));
  const file = join(dir, "test.sqlite");
  const db = new DB(file);
  const pending = [];
  const env = {
    DB: db,
    ASSETS: {
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/" || p.endsWith(".html") || p.endsWith(".css") || p.endsWith(".js")) {
          return new Response("<html><body>asset</body></html>", { headers: { "content-type": "text/html" } });
        }
        return new Response("not found", { status: 404 });
      },
    },
    SESSION_SECRET: "test-session-secret",
    ADMIN_TOKEN: "test-admin-token",
    TR_SECRET_KEY: "test-tr-secret",
    TR_PARTNER_ID: "26329",
    CPX_SECURE_KEY: "test-cpx-key",
    DEV_SHOW_CODE: "1",
    SURVEY_WALL_OPEN: "1",
    // Deliberately NOT set: RESEND_API_KEY (dev code path), TURNSTILE_SECRET (human check open),
    // PAYOUTS_CLOSED (payouts open for the test database only).
    ...overrides,
  };
  const ctx = {
    waitUntil(p) { pending.push(p); },
    passThroughOnException() {},
  };
  const call = async (path, opts = {}) => {
    const url = path.startsWith("http") ? path : "https://app.mintkash.test" + path;
    const headers = { ...(opts.headers || {}) };
    if (opts.jar && Object.keys(opts.jar).length) {
      headers.cookie = Object.entries(opts.jar).map(([k, v]) => `${k}=${v}`).join("; ");
    }
    let body;
    if (opts.form) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(opts.form).toString();
    } else if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    }
    if (opts.ip) headers["cf-connecting-ip"] = opts.ip;
    const req = new Request(url, { method: opts.method || "GET", headers, body, redirect: "manual" });
    // Cloudflare's request.cf: what the worker reads for network facts.
    try { req.cf = opts.cf || {}; } catch (_) {}
    const res = await worker.fetch(req, env, ctx);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    const jar = {};
    for (const c of setCookies) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      if (i > 0) jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
    }
    return { status: res.status, text, json, location: res.headers.get("location"), jar, res };
  };
  const drain = async () => { while (pending.length) await pending.shift(); };
  const close = () => { db.close(); try { rmSync(dir, { recursive: true, force: true }); } catch (_) {} };
  const sql = (q, ...p) => db.raw.prepare(q).all(...p.map(norm));
  const one = (q, ...p) => db.raw.prepare(q).get(...p.map(norm)) || null;
  return { env, call, drain, close, sql, one, db, file };
}

const rnd = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join("");
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
export { rnd, uniq };

/** Sign up (form post), read the dev code off the page, verify, return the session jar + user id. */
export async function newUser(h, label = "u", opts = {}) {
  const email = `${label}-${uniq()}@mintkash.test`;
  const phone = opts.phone || "010" + rnd(8);
  const jar = opts.jar || {};
  const up = await h.call("/api/signup", {
    method: "POST", form: { email, phone, "cf-turnstile-response": "" }, jar, ip: opts.ip, cf: opts.cf,
  });
  Object.assign(jar, up.jar);
  const code = (up.text.match(/(?:وضع التطوير|Dev mode)[\s\S]{0,200}?(\d{6})/) || [])[1];
  if (!code) throw new Error(`no dev code on signup page (status ${up.status}): ${up.text.slice(0, 300)}`);
  const v = await h.call("/api/verify", { method: "POST", form: { email, code, lang: "ar" }, jar, ip: opts.ip, cf: opts.cf });
  Object.assign(jar, v.jar);
  const me = await h.call("/api/v1/me", { jar, ip: opts.ip, cf: opts.cf });
  if (!me.json || !me.json.user) throw new Error(`no session after verify (status ${me.status}): ${me.text.slice(0, 200)}`);
  return { id: me.json.user.id, email, phone, jar, code, refCode: me.json.refCode, signup: up, verify: v };
}

export function trSign(secret, url) {
  // Same construction as the worker's trVerifyHash expects: HMAC-SHA1 base64url over the full URL
  // up to (not including) &hash=.
  const sig = createHmac("sha1", secret).update(url).digest("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${url}&hash=${sig}`;
}
