/**
 * MintKash — Cloudflare Pages Function (single-file app)
 * Routes:
 *   GET  /                     → static landing page (assets)
 *   GET  /app                  → dashboard (requires session)
 *   POST /api/signup           → create account, send email code
 *   POST /api/verify           → verify code, start session
 *   POST /api/logout
 *   POST /api/withdraw         → withdrawal request (gated)
 *   POST /api/cpx/postback     → CPX server-to-server reward credit
 *   GET  /admin                → manual review panel (?token=)
 *   POST /admin/decide         → approve / reject a withdrawal
 *
 * Bindings: DB (D1), ASSETS
 * Vars:     PAYOUTS_OPEN ("0"|"1"), EMAIL_FROM, DEV_SHOW_CODE ("0"|"1")
 * Secrets:  SESSION_SECRET, RESEND_API_KEY, TURNSTILE_SECRET, ADMIN_TOKEN, CPX_SECURE_KEY
 */

const MIN_WITHDRAW_PIASTERS = 5000;      // 50 EGP
const MONTHLY_CAP_PIASTERS = 200000;     // 2,000 EGP
const ACCOUNT_AGE_DAYS = 7;
const MIN_SURVEYS = 3;
const CODE_TTL_MIN = 15;
const SESSION_DAYS = 30;

// ---------------------------------------------------------------- utilities
const enc = new TextEncoder();

const b64url = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function sha256Hex(s) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}

function cookieGet(request, name) {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

function cookieSet(name, value, maxAgeSec) {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

async function makeSession(env, userId) {
  const exp = Date.now() + SESSION_DAYS * 86400_000;
  const payload = `${userId}.${exp}`;
  return `${payload}.${await hmac(env.SESSION_SECRET, payload)}`;
}

async function readSession(env, request) {
  const raw = cookieGet(request, "mk_s");
  if (!raw) return null;
  const [uid, exp, sig] = raw.split(".");
  if (!uid || !exp || !sig) return null;
  if (Number(exp) < Date.now()) return null;
  const expect = await hmac(env.SESSION_SECRET, `${uid}.${exp}`);
  if (expect !== sig) return null;
  return Number(uid);
}

const nowIso = () => new Date().toISOString();
const egp = (piasters) => (piasters / 100).toFixed(2);

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

function html(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", ...headers },
  });
}

const AR_MONTHS = ["يناير","فبراير","مارس","أبريل","مايو","يونيو","يوليو","أغسطس","سبتمبر","أكتوبر","نوفمبر","ديسمبر"];
function arDate(iso) {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${AR_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

// ---------------------------------------------------------------- schema
async function ensureSchema(db) {
  const stmts = [
    "CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, phone TEXT UNIQUE NOT NULL, email_verified INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, last_seen_at TEXT, signup_ip TEXT, device_hash TEXT, asn INTEGER, country TEXT)",
    "CREATE TABLE IF NOT EXISTS email_codes(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, code_hash TEXT NOT NULL, expires_at TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS ledger(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, delta INTEGER NOT NULL, kind TEXT NOT NULL, ref TEXT, created_at TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS ledger_user ON ledger(user_id)",
    "CREATE TABLE IF NOT EXISTS surveys(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, provider TEXT NOT NULL, provider_tx TEXT UNIQUE NOT NULL, amount INTEGER NOT NULL, created_at TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS surveys_user ON surveys(user_id)",
    "CREATE TABLE IF NOT EXISTS withdrawals(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, amount INTEGER NOT NULL, method TEXT NOT NULL, wallet TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', note TEXT, created_at TEXT NOT NULL, decided_at TEXT, paid_ref TEXT)",
    "CREATE INDEX IF NOT EXISTS withdrawals_status ON withdrawals(status)",
    "CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, name TEXT NOT NULL, meta TEXT, created_at TEXT NOT NULL)",
  ];
  await db.batch(stmts.map((q) => db.prepare(q)));
}

async function logEvent(env, userId, name, meta) {
  try {
    await env.DB.prepare("INSERT INTO events(user_id,name,meta,created_at) VALUES(?,?,?,?)")
      .bind(userId, name, meta ? JSON.stringify(meta) : null, nowIso()).run();
  } catch (_) { /* analytics must never break the request */ }
}

// ---------------------------------------------------------------- email
async function sendCodeEmail(env, to, code) {
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) return { sent: false, reason: "email_not_configured" };
  const body = {
    from: env.EMAIL_FROM,
    to: [to],
    subject: `كود الدخول على MintKash: ${code}`,
    html: `<div dir="rtl" style="font-family:system-ui,Segoe UI,Tahoma,sans-serif;line-height:1.9;color:#0B1F1A">
      <p style="font-size:18px;font-weight:700">كود الدخول على MintKash</p>
      <p style="font-size:34px;letter-spacing:8px;font-weight:800;color:#0A8A5F">${code}</p>
      <p>الكود صالح ${CODE_TTL_MIN} دقيقة ولمرة واحدة.</p>
      <p style="color:#61756F;font-size:13px">لو مش إنت اللي طلبته، تجاهل الرسالة.</p>
    </div>`,
  };
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) return { sent: false, reason: `resend_${r.status}` };
  return { sent: true };
}

// ---------------------------------------------------------------- turnstile
async function verifyTurnstile(env, token, ip) {
  if (!env.TURNSTILE_SECRET) return true; // not configured yet
  if (!token) return false;
  const form = new FormData();
  form.append("secret", env.TURNSTILE_SECRET);
  form.append("response", token);
  if (ip) form.append("remoteip", ip);
  const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
  const j = await r.json().catch(() => ({}));
  return !!j.success;
}

// ---------------------------------------------------------------- pages
const shell = (title, body, extraHead = "") => `<!DOCTYPE html>
<html lang="ar" dir="rtl"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#0A8A5F">
<link rel="apple-touch-icon" href="/icons/icon-192.png">
<script>if('serviceWorker' in navigator){addEventListener('load',()=>navigator.serviceWorker.register('/sw.js'))}</script>${extraHead}
<style>
  :root{--ink:#0B1F1A;--muted:#61756F;--mint:#12B981;--mint-deep:#0A8A5F;--wash:#E9F8F1;--line:#E3E8E4;--cream:#FBF8F1}
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:'Cairo','Noto Sans Arabic','Noto Sans Arabic UI',system-ui,-apple-system,'Segoe UI',sans-serif;background:var(--cream);color:var(--ink);line-height:1.8}
  .wrap{max-width:520px;margin:0 auto;padding:28px 20px 60px}
  .brand{display:flex;align-items:center;gap:9px;font-weight:800;font-size:20px;margin-bottom:22px}
  .mark{width:32px;height:32px;border-radius:10px;background:linear-gradient(145deg,var(--mint),var(--mint-deep));color:#fff;display:grid;place-items:center;font-weight:800}
  .card{background:#fff;border:1px solid var(--line);border-radius:20px;padding:22px}
  label{display:block;font-size:14px;font-weight:700;margin:14px 0 6px}
  input,select{width:100%;padding:12px 14px;border:1px solid var(--line);border-radius:12px;font:inherit;background:#fff}
  button{width:100%;margin-top:18px;padding:13px;border:0;border-radius:12px;background:linear-gradient(145deg,var(--mint),var(--mint-deep));color:#fff;font:inherit;font-weight:800;cursor:pointer}
  button:disabled{opacity:.5;cursor:not-allowed}
  .muted{color:var(--muted);font-size:13.5px}
  .hint{background:#FFFDF6;border:1px solid #F0E3BE;border-radius:14px;padding:14px 16px;font-size:13.5px;color:#5A4A1F;margin-bottom:18px}
  .balance{font-size:40px;font-weight:800;letter-spacing:-1px}
  .row{display:flex;justify-content:space-between;padding:9px 0;border-bottom:1px dashed var(--line);font-size:14px}
  .row:last-child{border:0}
  .pill{display:inline-block;font-size:12.5px;font-weight:800;padding:4px 10px;border-radius:999px;background:var(--wash);color:var(--mint-deep)}
  .err{background:#FDECEC;border:1px solid #F5C6C6;color:#8A2020;border-radius:12px;padding:10px 14px;font-size:14px;margin-top:14px}
  a{color:var(--mint-deep)}
</style></head>
<body><div class="wrap">
<div class="brand"><span class="mark">M</span> MintKash</div>
${body}
</div></body></html>`;

function signupPage(msg = "") {
  return shell("تسجيل الدخول · MintKash", `
  <div class="hint"><b>قبل ما تسجّل:</b> السحوبات بتفتح بعد أول تحصيل من شبكة الاستبيانات، متوقع نهاية يناير 2027. قبل كده بتجمع رصيدك وبتشوفه في حسابك، ومفيش أي فلوس بتدفعها إنت في أي خطوة.</div>
  <div class="card">
    <h2 style="font-size:20px;margin-bottom:6px">سجّل أو ادخل</h2>
    <p class="muted">بنبعتلك كود على الإيميل، مفيش باسورد تتنساه.</p>
    ${msg ? `<div class="err">${msg}</div>` : ""}
    <form method="post" action="/api/signup">
      <label>الإيميل</label>
      <input name="email" type="email" required autocomplete="email" placeholder="name@example.com">
      <label>رقم الموبايل (مصري)</label>
      <input name="phone" type="tel" required placeholder="01xxxxxxxxx" pattern="01[0-9]{9}">
      <div id="ts" style="margin-top:14px"></div>
      <button type="submit">ابعتلي كود</button>
    </form>
  </div>
  <p class="muted" style="margin-top:16px">بالتسجيل إنت موافق على <a href="/terms">الشروط</a> و<a href="/privacy">الخصوصية</a>.</p>
  `);
}

function verifyPage(email, devCode = "") {
  return shell("تأكيد الكود · MintKash", `
  <div class="card">
    <h2 style="font-size:20px;margin-bottom:6px">اكتب الكود</h2>
    <p class="muted">بعتناه على ${email}. صالح 15 دقيقة.</p>
    ${devCode ? `<div class="hint">وضع التطوير: الكود ${devCode}</div>` : ""}
    <form method="post" action="/api/verify">
      <input type="hidden" name="email" value="${email}">
      <label>الكود</label>
      <input name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required autofocus>
      <button type="submit">تأكيد ودخول</button>
    </form>
  </div>`);
}

function dashboardPage(u, stats, withdrawals) {
  const balance = stats.balance || 0;
  const remaining = Math.max(0, MIN_WITHDRAW_PIASTERS - balance);
  const payoutsOpen = stats.payoutsOpen;
  return shell("حسابي · MintKash", `
  <div class="card" style="margin-bottom:16px">
    <div class="muted">رصيدك</div>
    <div class="balance">${egp(balance)} <span style="font-size:18px;color:var(--muted)">جنيه</span></div>
    <div class="muted" style="margin-top:6px">${remaining > 0
      ? `متبقي ${egp(remaining)} جنيه وتقدر تسحب (الحد الأدنى 50 جنيه)`
      : "وصلت للحد الأدنى للسحب"}</div>
    <div class="row" style="margin-top:12px"><span>استبيانات مكتملة</span><b>${stats.surveys}</b></div>
    <div class="row"><span>الحساب اتعمل</span><b>${arDate(u.created_at)}</b></div>
  </div>

  <div class="hint">${payoutsOpen
    ? "السحوبات مفتوحة دلوقتي. أول سحبة بتتراجع يدويًا وبعدها بتتنفذ في 48 ساعة."
    : "السحوبات لسه مقفولة. بتفتح بعد أول تحصيل من شبكة الاستبيانات، متوقع <b>نهاية يناير 2027</b>. رصيدك محفوظ وبيزيد."}</div>

  <div class="card">
    <h2 style="font-size:18px;margin-bottom:10px">طلب سحب</h2>
    <form method="post" action="/api/withdraw">
      <label>المبلغ بالجنيه</label>
      <input name="amount" inputmode="decimal" required placeholder="50" ${payoutsOpen ? "" : "disabled"}>
      <label>الطريقة</label>
      <select name="method" ${payoutsOpen ? "" : "disabled"}>
        <option value="vodafone">فودافون كاش</option>
        <option value="instapay">إنستاباي</option>
        <option value="fawry">كاش من فوري</option>
      </select>
      <label>رقم المحفظة أو الحساب</label>
      <input name="wallet" required placeholder="01xxxxxxxxx" ${payoutsOpen ? "" : "disabled"}>
      <button type="submit" ${payoutsOpen ? "" : "disabled"}>اطلب السحب</button>
    </form>
    <p class="muted" style="margin-top:10px">سقف السحب الشهري 2,000 جنيه. أول سحبة لكل حساب بتراجع يدويًا.</p>
  </div>

  ${withdrawals.length ? `<div class="card" style="margin-top:16px">
    <h2 style="font-size:18px;margin-bottom:8px">طلباتك</h2>
    ${withdrawals.map((w) => `<div class="row"><span>${egp(w.amount)} جنيه · ${arDate(w.created_at)}</span>
      <span class="pill">${w.status === "pending" ? "قيد المراجعة" : w.status === "paid" ? "تم الدفع" : w.status === "rejected" ? "مرفوض" : w.status}</span></div>`).join("")}
  </div>` : ""}

  <form method="post" action="/api/logout" style="margin-top:18px">
    <button style="background:#fff;color:var(--muted);border:1px solid var(--line)">خروج</button>
  </form>`);
}

// ---------------------------------------------------------------- handlers
async function handleSignup(env, request) {
  const ip = request.headers.get("CF-Connecting-IP") || "";
  const cf = request.cf || {};
  const form = await request.formData();
  const email = String(form.get("email") || "").trim().toLowerCase();
  const phone = String(form.get("phone") || "").replace(/[^0-9]/g, "");
  const tsToken = String(form.get("cf-turnstile-response") || "");

  await ensureSchema(env.DB);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return html(signupPage("الإيميل مش صحيح."), 400);
  if (!/^01[0-9]{9}$/.test(phone)) return html(signupPage("رقم الموبايل لازم يكون 11 رقم ويبدأ بـ01."), 400);
  if (!(await verifyTurnstile(env, tsToken, ip))) return html(signupPage("فشل التحقق إنك مش روبوت. جرّب تاني."), 400);

  const existing = await env.DB.prepare("SELECT * FROM users WHERE email=? OR phone=?").bind(email, phone).first();
  let userId;
  if (existing) {
    if (existing.email !== email || existing.phone !== phone) {
      return html(signupPage("الإيميل أو الرقم مستخدم في حساب تاني."), 409);
    }
    userId = existing.id;
  } else {
    const res = await env.DB.prepare(
      "INSERT INTO users(email,phone,email_verified,created_at,signup_ip,device_hash,asn,country) VALUES(?,?,0,?,?,?,?,?)"
    ).bind(email, phone, nowIso(), ip, String(form.get("dh") || ""), cf.asn || null, cf.country || null).run();
    userId = res.meta.last_row_id;
    await logEvent(env, userId, "signup", { country: cf.country || null });
  }

  // rate limit: one code per email per 60 seconds
  const last = await env.DB.prepare(
    "SELECT created_at FROM email_codes WHERE user_id=? ORDER BY id DESC LIMIT 1"
  ).bind(userId).first();
  if (last && Date.now() - new Date(last.created_at).getTime() < 60_000) {
    return html(verifyPage(email), 200);
  }

  const code = String(Math.floor(100000 + Math.random() * 900000));
  await env.DB.prepare(
    "INSERT INTO email_codes(user_id,code_hash,expires_at,used,created_at) VALUES(?,?,?,0,?)"
  ).bind(userId, await sha256Hex(code), new Date(Date.now() + CODE_TTL_MIN * 60_000).toISOString(), nowIso()).run();

  const sent = await sendCodeEmail(env, email, code);
  await logEvent(env, userId, "code_sent", sent);

  if (!sent.sent && env.DEV_SHOW_CODE === "1") return html(verifyPage(email, code), 200);
  if (!sent.sent) return html(signupPage("مش قادرين نبعت الإيميل دلوقتي. جرّب بعد شوية."), 503);
  return html(verifyPage(email), 200);
}

async function handleVerify(env, request) {
  const form = await request.formData();
  const email = String(form.get("email") || "").trim().toLowerCase();
  const code = String(form.get("code") || "").trim();
  const u = await env.DB.prepare("SELECT * FROM users WHERE email=?").bind(email).first();
  if (!u) return html(signupPage("الحساب مش موجود."), 404);

  const row = await env.DB.prepare(
    "SELECT * FROM email_codes WHERE user_id=? AND used=0 ORDER BY id DESC LIMIT 1"
  ).bind(u.id).first();
  if (!row || new Date(row.expires_at) < new Date()) return html(verifyPage(email, ""), 400);
  if (row.code_hash !== (await sha256Hex(code))) return html(verifyPage(email, ""), 400);

  await env.DB.batch([
    env.DB.prepare("UPDATE email_codes SET used=1 WHERE id=?").bind(row.id),
    env.DB.prepare("UPDATE users SET email_verified=1, last_seen_at=? WHERE id=?").bind(nowIso(), u.id),
  ]);
  await logEvent(env, u.id, "verified");

  const session = await makeSession(env, u.id);
  return new Response(null, {
    status: 303,
    headers: { Location: "/app", "Set-Cookie": cookieSet("mk_s", session, SESSION_DAYS * 86400) },
  });
}

async function userStats(env, userId) {
  const balanceRow = await env.DB.prepare("SELECT COALESCE(SUM(delta),0) AS b FROM ledger WHERE user_id=?").bind(userId).first();
  const surveyRow = await env.DB.prepare("SELECT COUNT(*) AS c FROM surveys WHERE user_id=?").bind(userId).first();
  const monthSpent = await env.DB.prepare(
    "SELECT COALESCE(SUM(amount),0) AS s FROM withdrawals WHERE user_id=? AND status IN ('pending','approved','paid') AND created_at >= ?"
  ).bind(userId, new Date(Date.now() - 30 * 86400_000).toISOString()).first();
  const pending = await env.DB.prepare(
    "SELECT COUNT(*) AS c FROM withdrawals WHERE user_id=? AND status='pending'"
  ).bind(userId).first();
  return {
    balance: balanceRow.b || 0,
    surveys: surveyRow.c || 0,
    monthSpent: monthSpent.s || 0,
    pending: pending.c || 0,
    payoutsOpen: env.PAYOUTS_OPEN === "1",
  };
}

async function handleWithdraw(env, request, userId) {
  const u = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(userId).first();
  const stats = await userStats(env, userId);
  const back = (msg) => html(dashboardPage(u, stats, []).replace("</div></body>", `<div class="err" style="margin-top:16px">${msg}</div></div></body>`), 400);

  if (env.PAYOUTS_OPEN !== "1") return back("السحوبات لسه مقفولة. بتفتح بعد أول تحصيل من الشبكة، متوقع نهاية يناير 2027.");

  const form = await request.formData();
  const amount = Math.round(Number(String(form.get("amount") || "0").replace(",", ".")) * 100);
  const method = String(form.get("method") || "");
  const wallet = String(form.get("wallet") || "").trim();

  if (!["vodafone", "instapay", "fawry"].includes(method)) return back("اختار طريقة سحب.");
  if (!Number.isFinite(amount) || amount < MIN_WITHDRAW_PIASTERS) return back("الحد الأدنى للسحب 50 جنيه.");
  if (amount > stats.balance) return back("المبلغ أكبر من رصيدك.");
  if (stats.monthSpent + amount > MONTHLY_CAP_PIASTERS) return back("تجاوزت سقف السحب الشهري (2,000 جنيه).");
  if (stats.pending > 0) return back("عندك طلب سحب قيد المراجعة.");
  const ageDays = (Date.now() - new Date(u.created_at).getTime()) / 86400_000;
  if (ageDays < ACCOUNT_AGE_DAYS) return back(`الحساب لازم يكون أقدم من ${ACCOUNT_AGE_DAYS} أيام.`);
  if (stats.surveys < MIN_SURVEYS) return back(`محتاج ${MIN_SURVEYS} استبيانات مكتملة على الأقل.`);
  if (wallet.length < 8) return back("رقم المحفظة مش صحيح.");

  await env.DB.prepare(
    "INSERT INTO withdrawals(user_id,amount,method,wallet,status,created_at) VALUES(?,?,?,?,'pending',?)"
  ).bind(userId, amount, method, wallet, nowIso()).run();
  await logEvent(env, userId, "withdraw_request", { amount, method });

  return new Response(null, { status: 303, headers: { Location: "/app?ok=1" } });
}

async function handleCpxPostback(env, request, url) {
  // CPX sends: status, trans_id, user_id, amount_local, amount_usd, offer_id, hash, ip_click
  const p = url.searchParams;
  const status = p.get("status");
  const transId = p.get("trans_id");
  const userId = Number(p.get("user_id"));
  const amountLocal = Math.round(Number(p.get("amount_local") || "0") * 100);
  const hash = p.get("hash") || "";

  if (!transId || !userId || !env.CPX_SECURE_KEY) return json({ error: "bad_request" }, 400);

  const expect = await sha256Hex(`${transId}-${userId}-${env.CPX_SECURE_KEY}`);
  if (hash.toLowerCase() !== expect.toLowerCase()) return json({ error: "bad_hash" }, 403);
  if (status !== "1") return json({ ok: true, ignored: "not_completed" });

  const dupe = await env.DB.prepare("SELECT id FROM surveys WHERE provider_tx=?").bind(transId).first();
  if (dupe) return json({ ok: true, duplicate: true });

  await env.DB.batch([
    env.DB.prepare("INSERT INTO surveys(user_id,provider,provider_tx,amount,created_at) VALUES(?,?,?,?,?)")
      .bind(userId, "cpx", transId, amountLocal, nowIso()),
    env.DB.prepare("INSERT INTO ledger(user_id,delta,kind,ref,created_at) VALUES(?,?,?,?,?)")
      .bind(userId, amountLocal, "survey", transId, nowIso()),
  ]);
  await logEvent(env, userId, "survey_credited", { amountLocal, provider: "cpx" });
  return json({ ok: true });
}

async function handleAdmin(env, request, url) {
  const token = url.searchParams.get("token") || "";
  if (!env.ADMIN_TOKEN || token !== env.ADMIN_TOKEN) return html(shell("لوحة الإدارة", `<div class="card">مش مسموح.</div>`), 403);

  if (request.method === "POST") {
    const form = await request.formData();
    const id = Number(form.get("id"));
    const action = String(form.get("action"));
    const paidRef = String(form.get("paid_ref") || "").trim();
    const status = action === "approve" ? "paid" : action === "reject" ? "rejected" : null;
    if (!status) return html(shell("لوحة الإدارة", `<div class="card">إجراء غير معروف.</div>`), 400);
    await env.DB.prepare("UPDATE withdrawals SET status=?, decided_at=?, paid_ref=? WHERE id=? AND status='pending'")
      .bind(status, nowIso(), paidRef || null, id).run();
    return new Response(null, { status: 303, headers: { Location: `/admin?token=${encodeURIComponent(token)}` } });
  }

  const rows = await env.DB.prepare(
    `SELECT w.*, u.email, u.phone, u.created_at AS user_created
     FROM withdrawals w JOIN users u ON u.id=w.user_id
     WHERE w.status='pending' ORDER BY w.created_at ASC LIMIT 100`
  ).all();

  const list = (rows.results || []).map((w) => `
    <div class="card" style="margin-bottom:12px">
      <div class="row"><span>${w.email}</span><b>${egp(w.amount)} جنيه</b></div>
      <div class="row"><span>الطريقة</span><b>${w.method}</b></div>
      <div class="row"><span>المحفظة</span><b dir="ltr">${w.wallet}</b></div>
      <div class="row"><span>الحساب من</span><b>${arDate(w.user_created)}</b></div>
      <form method="post" action="/admin?token=${encodeURIComponent(token)}" style="display:flex;gap:8px;margin-top:12px">
        <input type="hidden" name="id" value="${w.id}">
        <input name="paid_ref" placeholder="رقم عملية الدفع" style="flex:1">
        <button name="action" value="approve" style="width:auto;padding:10px 16px">تم الدفع</button>
        <button name="action" value="reject" style="width:auto;padding:10px 16px;background:#B23A3A">رفض</button>
      </form>
    </div>`).join("") || `<div class="card">مفيش طلبات معلقة.</div>`;

  const counts = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM users) AS users,
            (SELECT COUNT(*) FROM users WHERE email_verified=1) AS verified,
            (SELECT COUNT(*) FROM surveys) AS surveys,
            (SELECT COUNT(*) FROM withdrawals WHERE status='pending') AS pending`
  ).first();

  return html(shell("لوحة الإدارة · MintKash", `
    <div class="card" style="margin-bottom:16px">
      <div class="row"><span>حسابات</span><b>${counts.users}</b></div>
      <div class="row"><span>مؤكدة</span><b>${counts.verified}</b></div>
      <div class="row"><span>استبيانات مكتملة</span><b>${counts.surveys}</b></div>
      <div class="row"><span>سحوبات معلقة</span><b>${counts.pending}</b></div>
    </div>${list}`));
}

// ---------------------------------------------------------------- router
export default {
  async fetch(request, env, ctx) {
    try {
      if (!env.DB) return json({ error: "db_not_bound" }, 503);
      return await handle(request, env, ctx);
    } catch (err) {
      return json({ error: "server_error", detail: String((err && err.message) || err) }, 500);
    }
  },
};

async function handle(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/api/signup" && request.method === "POST") return handleSignup(env, request);
  if (path === "/api/verify" && request.method === "POST") return handleVerify(env, request);
  if (path === "/api/cpx/postback") return handleCpxPostback(env, request, url);
  if (path === "/admin") return handleAdmin(env, request, url);

  if (path === "/api/logout" && request.method === "POST") {
    return new Response(null, { status: 303, headers: { Location: "/", "Set-Cookie": cookieSet("mk_s", "", 0) } });
  }

  if (path === "/app") {
    const userId = await readSession(env, request);
    if (!userId) return new Response(null, { status: 303, headers: { Location: "/signup" } });
    await ensureSchema(env.DB);
    const u = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(userId).first();
    if (!u) return new Response(null, { status: 303, headers: { Location: "/signup" } });
    await env.DB.prepare("UPDATE users SET last_seen_at=? WHERE id=?").bind(nowIso(), userId).run();
    const stats = await userStats(env, userId);
    const ws = await env.DB.prepare("SELECT * FROM withdrawals WHERE user_id=? ORDER BY id DESC LIMIT 10").bind(userId).all();
    return html(dashboardPage(u, stats, ws.results || []));
  }

  if (path === "/api/withdraw" && request.method === "POST") {
    const userId = await readSession(env, request);
    if (!userId) return json({ error: "unauthorized" }, 401);
    return handleWithdraw(env, request, userId);
  }

  if (path === "/signup") return html(signupPage());

  // static assets (landing page, terms, privacy)
  return env.ASSETS.fetch(request);
}
