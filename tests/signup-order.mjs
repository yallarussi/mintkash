// The account row must not exist before the mail provider has accepted the login code.
//
// On 2026-12-21 a signup whose mail was refused (reserved domain) left a users row that could never
// receive a code and answered 503: a person on a screen they could not finish, plus a row that
// pollutes every user count. The order is now: send, then create. This test holds that order by
// running the real handler against a database shim, once with the provider refusing and once with it
// accepting, and looking at what reached the database.
//
// It needs no network, no Cloudflare account and no staging deploy: `node tests/signup-order.mjs`.

import worker from "../_worker.js";

let timeline = [];
let executed = [];

function fakeDB() {
  const stmt = (sql) => {
    const s = {
      sql,
      args: [],
      bind(...a) { s.args = a; return s; },
      async first() {
        executed.push({ op: "first", sql });
        if (/FROM users WHERE email=\?/.test(sql)) return null;   // brand-new address
        if (/FROM users WHERE phone=\?/.test(sql)) return null;   // brand-new number
        if (/SELECT id FROM users WHERE ref_code/.test(sql)) return null;
        if (/COUNT\(\*\)/.test(sql)) return { c: 0 };
        return null;
      },
      async all() { executed.push({ op: "all", sql }); return { results: [] }; },
      async run() {
        executed.push({ op: "run", sql, args: s.args });
        if (/INSERT INTO users/.test(sql)) timeline.push("insert_users");
        if (/INSERT INTO email_codes/.test(sql)) timeline.push("insert_code");
        return { meta: { last_row_id: 99, changes: 1 } };
      },
    };
    return s;
  };
  return { prepare: stmt, batch: async (list) => list.map(() => ({ meta: { changes: 1 } })) };
}

function makeEnv() {
  return {
    DB: fakeDB(),
    RESEND_API_KEY: "test-key-not-used",
    EMAIL_FROM: "MintKash <contact@example.invalid>",
    TURNSTILE_ENFORCE: "0", // no TURNSTILE_SECRET in this env, so the human check passes locally
  };
}

function signupRequest(email, phone) {
  const form = new FormData();
  form.set("email", email);
  form.set("phone", phone);
  form.set("cf-turnstile-response", "local-test");
  return new Request("https://app.mintkash.com/api/signup", { method: "POST", body: form });
}

function stubMail({ ok }) {
  globalThis.fetch = async (url) => {
    if (String(url).includes("api.resend.com")) {
      timeline.push(ok ? "mail_accepted" : "mail_refused");
      return { ok, status: ok ? 200 : 422, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
}

const ctx = { waitUntil() {} };
const results = [];
function check(name, pass, detail = "") {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

// 1. The provider refuses the mail. Nothing may be created, and the person must be told.
{
  timeline = []; executed = [];
  stubMail({ ok: false });
  const res = await worker.fetch(signupRequest("order-refused@mintkash.com", "01000000091"), makeEnv(), ctx);
  const body = await res.text();
  const userInsert = executed.filter((e) => /INSERT INTO users/.test(e.sql)).length;
  const codeInsert = executed.filter((e) => /INSERT INTO email_codes/.test(e.sql)).length;
  check("refused mail answers 503", res.status === 503, `status ${res.status}`);
  check("refused mail creates no account row", userInsert === 0, `${userInsert} INSERT INTO users`);
  check("refused mail stores no code", codeInsert === 0, `${codeInsert} INSERT INTO email_codes`);
  check("refused mail tells the person", /مش قادرين نبعت الإيميل|cannot send email/i.test(body));
  check("refused mail is recorded", executed.some((e) => /INSERT INTO events/.test(e.sql) && (e.args || []).includes("signup_blocked")));
}

// 2. The provider accepts it. The row appears, and only after the send.
{
  timeline = []; executed = [];
  stubMail({ ok: true });
  const res = await worker.fetch(signupRequest("order-accepted@mintkash.com", "01000000092"), makeEnv(), ctx);
  await res.text();
  const userInsert = executed.filter((e) => /INSERT INTO users/.test(e.sql)).length;
  const codeInsert = executed.filter((e) => /INSERT INTO email_codes/.test(e.sql)).length;
  check("accepted mail answers 200", res.status === 200, `status ${res.status}`);
  check("accepted mail creates one account row", userInsert === 1, `${userInsert} INSERT INTO users`);
  check("accepted mail stores one code", codeInsert === 1, `${codeInsert} INSERT INTO email_codes`);
  check("the send happens before the account row", timeline.indexOf("mail_accepted") === 0 && timeline.indexOf("insert_users") > 0, timeline.join(" -> "));
  check("the code row follows the account row", timeline.indexOf("insert_code") > timeline.indexOf("insert_users"), timeline.join(" -> "));
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.error("the signup order is broken: a failed send would leave an account behind");
  process.exit(1);
}
console.log("OK: no account row exists without a code that was accepted for sending");
