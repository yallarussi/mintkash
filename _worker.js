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
    "CREATE TABLE IF NOT EXISTS daily_claims(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, claim_day TEXT NOT NULL, amount INTEGER NOT NULL, created_at TEXT NOT NULL, UNIQUE(user_id, claim_day))",
    "CREATE TABLE IF NOT EXISTS offers(id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, minutes INTEGER NOT NULL DEFAULT 5, reward INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1, url TEXT, created_at TEXT NOT NULL)",
  ];
  await db.batch(stmts.map((q) => db.prepare(q)));
  // lightweight migrations: add columns if the table predates them
  for (const sql of [
    "ALTER TABLE users ADD COLUMN referred_by INTEGER",
    "ALTER TABLE users ADD COLUMN ref_code TEXT",
  ]) {
    try { await db.prepare(sql).run(); } catch (_) { /* already exists */ }
  }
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
  .nav{display:flex;gap:8px;margin-bottom:16px}
  .nav a{flex:1;text-align:center;padding:10px;border-radius:12px;background:#fff;border:1px solid var(--line);font-weight:800;font-size:14px;color:var(--muted);text-decoration:none}
  .nav a.on{background:var(--wash);color:var(--mint-deep);border-color:#CFEEDF}
  .chips{display:flex;gap:8px;margin-bottom:14px}
  .chip{padding:8px 14px;border-radius:999px;background:#fff;border:1px solid var(--line);font-size:13.5px;font-weight:700;color:var(--muted);text-decoration:none}
  .chip.on{background:var(--ink);color:#fff;border-color:var(--ink)}
  .list{display:grid;gap:10px}
  .offer{display:flex;align-items:center;justify-content:space-between;gap:12px;background:#fff;border:1px solid var(--line);border-radius:16px;padding:14px 16px;text-decoration:none;color:inherit}
  .offer-title{font-weight:800;font-size:15px}
  .offer-meta{font-size:12.5px;color:var(--muted);margin-top:3px}
  .offer-reward{font-weight:800;font-size:17px;color:var(--mint-deep);white-space:nowrap}
  .offer-reward span{font-size:13px;color:var(--muted);margin-inline-start:4px}
  .demo{font-size:10.5px;font-weight:800;background:#FFF4D6;color:#8A6A12;padding:2px 7px;border-radius:999px;vertical-align:middle}
  .req{padding-inline-start:20px;font-size:14px;color:#22352F}
  .req li{margin-bottom:6px}
</style></head>
<body><div class="wrap">
<div class="brand"><span class="mark">M</span> MintKash</div>
${body}
</div></body></html>`;

function signupPage(msg = "") {
  return shell("تسجيل الدخول · MintKash", `
  <h1 style="font-size:26px;line-height:1.5;letter-spacing:-.4px;margin-bottom:8px">جاوب أسئلة من موبايلك، وحوّل نقاطك لجنيهات على فودافون كاش</h1>
  <p class="muted" style="margin-bottom:18px">الاستبيان بياخد حوالي ١٠ دقايق، والنقاط بتتجمع في حسابك وتتحول لجنيهات.</p>

  <div class="card" style="margin-bottom:16px">
    <span class="pill">عينة من الأسئلة</span>
    <p style="font-weight:800;margin:10px 0 12px">بتشتري أونلاين كام مرة في الشهر؟</p>
    <div class="chips" style="flex-wrap:wrap">
      <span class="chip">مفيش خالص</span>
      <span class="chip">١–٣ مرات</span>
      <span class="chip">أكتر من ٣</span>
    </div>
    <p class="muted">كل سؤال بتجاوبه بيضيف نقاط لحسابك.</p>
  </div>

  <div class="card">
    <h2 style="font-size:20px;margin-bottom:6px">ابدأ أول استطلاع</h2>
    <p class="muted">سجّل بالإيميل ورقم الموبايل، وهنبعتلك كود تأكيد. مفيش باسورد تتنساه.</p>
    ${msg ? `<div class="err">${msg}</div>` : ""}
    <form method="post" action="/api/signup">
      <label>الإيميل</label>
      <input name="email" type="email" required autocomplete="email" placeholder="name@example.com">
      <label>رقم الموبايل (مصري)</label>
      <input name="phone" type="tel" required placeholder="01xxxxxxxxx" pattern="01[0-9]{9}">
      <div id="ts" style="margin-top:14px"></div>
      <button type="submit">ابدأ أول استطلاع</button>
    </form>
  </div>
  <div class="hint" style="margin-top:16px"><b>قبل ما تسجّل:</b> السحوبات بتفتح بعد أول تحصيل من شبكة الاستبيانات، متوقع نهاية يناير 2027. قبل كده بتجمع رصيدك وبتشوفه في حسابك، ومفيش أي فلوس بتدفعها إنت في أي خطوة.</div>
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
  <div class="nav"><a class="on" href="/app">الحساب</a><a href="/balance">الرصيد</a><a href="/discover">اكتشف</a><a href="/daily">اليومي</a></div>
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


  ${env.MONETAG_ZONE_ID ? `<div id="mk-ad-note" class="muted" style="margin-top:14px;font-size:12px">الإعلانات اللي بتشوفها هنا بتساعدنا نغطي مصاريف الدفع. مفيش نقاط مقابل الإعلانات.</div>
  <script>
  (function(){
    var zone = ${JSON.stringify(env.MONETAG_ZONE_ID)};
    var loaded = false;
    function loadAd(){
      if (loaded) return; loaded = true;
      var s = document.createElement('script');
      s.src = 'https://libtl.com/sdk.js';
      s.dataset.zone = zone;
      s.dataset.sdk = 'show_' + zone;
      s.async = true;
      document.body.appendChild(s);
    }
    var t = null;
    function onFirst(){
      ['pointerdown','keydown','scroll','touchstart'].forEach(function(e){ window.removeEventListener(e, onFirst); });
      if (t) clearTimeout(t);
      t = setTimeout(loadAd, 2500); // بعد أول تفاعل + ثانيتين هدوء
    }
    ['pointerdown','keydown','scroll','touchstart'].forEach(function(e){ window.addEventListener(e, onFirst, { once:true, passive:true }); });
  })();
  </script>` : ""}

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

  const host = new URL(request.url).hostname;
  const isLocal = host === "localhost" || host === "127.0.0.1";
  if (!sent.sent && env.DEV_SHOW_CODE === "1" && isLocal) return html(verifyPage(email, code), 200);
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


// ---------------------------------------------------------------- offers
const DEMO_OFFERS = [
  { id: 1, provider: "cpx", kind: "survey", title: "استبيان عن العادات الشرائية", minutes: 6, reward: 1200, demo: true },
  { id: 2, provider: "cpx", kind: "survey", title: "رأيك في خدمات المحمول", minutes: 9, reward: 1850, demo: true },
  { id: 3, provider: "offerwall", kind: "offer", title: "جرّب تطبيق ووصّل للمستوى 3", minutes: 20, reward: 4000, demo: true },
  { id: 4, provider: "offerwall", kind: "offer", title: "سجّل في خدمة توصيل", minutes: 4, reward: 900, demo: true },
];

async function loadOffers(env, filter) {
  await ensureSchema(env.DB);
  let rows = [];
  try {
    const q = await env.DB.prepare("SELECT * FROM offers WHERE active=1 ORDER BY reward DESC LIMIT 50").all();
    rows = q.results || [];
  } catch (_) { rows = []; }
  if (rows.length === 0 && env.DEMO_OFFERS === "1") rows = DEMO_OFFERS;
  if (filter === "quick") rows = rows.filter((o) => Number(o.minutes) <= 5);
  if (filter === "top") rows = [...rows].sort((a, b) => b.reward - a.reward);
  return rows;
}

const KIND_LABEL = { survey: "استبيان", offer: "عرض", game: "لعبة" };
const PROVIDER_LABEL = { cpx: "CPX", offerwall: "شبكة عروض", demo: "نموذج" };

function offerCard(o) {
  return `<a class="offer" href="/offer/${o.id}">
    <div class="offer-main">
      <div class="offer-title">${o.title}${o.demo ? ' <span class="demo">نموذج</span>' : ""}</div>
      <div class="offer-meta">${KIND_LABEL[o.kind] || o.kind} · ${o.minutes} دقايق · ${PROVIDER_LABEL[o.provider] || o.provider}</div>
    </div>
    <div class="offer-reward">${egp(o.reward)}<span>جنيه</span></div>
  </a>`;
}

function discoverPage(filter, offers) {
  const chip = (key, label) => `<a class="chip ${filter === key ? "on" : ""}" href="/discover?f=${key}">${label}</a>`;
  return shell("اكتشف · MintKash", `
  <div class="nav"><a href="/app">الحساب</a><a class="on" href="/discover">اكتشف</a></div>
  <div class="chips">${chip("all", "الكل")}${chip("quick", "سريع")}${chip("top", "أعلى دفع")}</div>
  ${offers.length ? `<div class="list">${offers.map(offerCard).join("")}</div>`
    : `<div class="card" style="text-align:center"><p style="font-weight:800;margin-bottom:6px">مفيش عروض متاحة دلوقتي</p>
       <p class="muted">بنضيف عروض جديدة كل يوم. ارجع بكرة أو ابدأ من صفحة الحساب.</p></div>`}
  <p class="muted" style="margin-top:18px;font-size:14px;line-height:1.9">المكافأة اللي بتشوفها هي اللي بتتضاف لرصيدك. السحوبات لسه مقفولة وبتفتح بعد أول تحصيل من الشبكة.</p>`);
}

function offerPage(o) {
  if (!o) return shell("العرض · MintKash", `<div class="card">العرض مش موجود.</div>`);
  return shell("العرض · MintKash", `
  <div class="nav"><a href="/discover">اكتشف</a><a class="on" href="#">تفاصيل العرض</a></div>
  <div class="card">
    <div class="offer-title" style="font-size:19px">${o.title}${o.demo ? ' <span class="demo">نموذج</span>' : ""}</div>
    <div class="offer-meta" style="margin-top:6px">${KIND_LABEL[o.kind] || o.kind} · ${o.minutes} دقايق · ${PROVIDER_LABEL[o.provider] || o.provider}</div>
    <div class="balance" style="margin-top:14px">${egp(o.reward)}</div>
    <div class="muted" style="font-size:15px;margin-top:2px">جنيه مصري</div>
    <h3 style="font-size:15px;margin:18px 0 6px">إيه المطلوب منك</h3>
    <ul class="req">
      <li>تكمّل لحد آخر سؤال من غير ما تسرع، الإجابات المتضاربة بترفض.</li>
      <li>تستخدم بياناتك الحقيقية، مفيش حسابات مكررة.</li>
      <li>تخلّي الصفحة مفتوحة لحد ما تشوف رسالة الإكمال.</li>
    </ul>
    <div class="hint" style="margin-top:16px">المكافأة بتتحسب لما الشبكة تأكد الإكمال، وده بياخد من دقيقة لعشر دقايق عادةً.</div>
    <button disabled style="margin-top:16px">العروض بتفتح قريب</button>
    <p class="muted" style="margin-top:8px;font-size:12.5px">حائط الاستبيانات لسه مش متوصل. أول ما يتفتح، الزرار ده هيشتغل.</p>
  </div>`);
}


// ---------------------------------------------------------------- screens 3-5
const DAILY_BONUS = 10; // 0.10 EGP
const REFERRAL_PCT = 5;

function dayKey(d = new Date()) { return d.toISOString().slice(0, 10); }

async function balanceData(env, userId) {
  const bal = await env.DB.prepare("SELECT COALESCE(SUM(delta),0) AS b FROM ledger WHERE user_id=?").bind(userId).first();
  const pend = await env.DB.prepare("SELECT COALESCE(SUM(amount),0) AS p FROM withdrawals WHERE user_id=? AND status IN ('pending','approved')").bind(userId).first();
  const paid = await env.DB.prepare("SELECT COALESCE(SUM(amount),0) AS p FROM withdrawals WHERE user_id=? AND status='paid'").bind(userId).first();
  const moves = await env.DB.prepare("SELECT delta,kind,created_at FROM ledger WHERE user_id=? ORDER BY id DESC LIMIT 12").bind(userId).all();
  const total = bal.b || 0;
  const pending = pend.p || 0;
  return { total, pending, paid: paid.p || 0, available: Math.max(0, total - pending), moves: moves.results || [] };
}

function balancePage(b) {
  return shell("الرصيد · MintKash", `
  <div class="nav"><a href="/app">الحساب</a><a class="on" href="/balance">الرصيد</a><a href="/discover">اكتشف</a><a href="/daily">اليومي</a></div>
  <div class="card">
    <div class="muted">متاح للسحب</div>
    <div class="balance">${egp(b.available)}</div>
    <div class="muted" style="font-size:15px">جنيه</div>
    <div class="row" style="margin-top:14px"><span>رصيد معلّق (طلب سحب قيد المراجعة)</span><b>${egp(b.pending)} جنيه</b></div>
    <div class="row"><span>اتدفع لك قبل كده</span><b>${egp(b.paid)} جنيه</b></div>
    <div class="row"><span>إجمالي رصيدك</span><b>${egp(b.total)} جنيه</b></div>
  </div>
  <div class="card" style="margin-top:14px">
    <h3 style="font-size:15px;margin-bottom:8px">آخر الحركات</h3>
    ${b.moves.length ? b.moves.map((m) => `<div class="row"><span>${m.kind === "survey" ? "استبيان مكتمل" : m.kind === "daily" ? "مكافأة يومية" : m.kind}</span>
      <b style="color:${m.delta >= 0 ? "var(--mint-deep)" : "#B23A3A"}">${m.delta >= 0 ? "+" : ""}${egp(m.delta)}</b></div>`).join("")
      : `<p class="muted">مفيش حركات لسه.</p>`}
  </div>
  <div class="hint" style="margin-top:14px">السحوبات بتفتح بعد أول تحصيل من شبكة الاستبيانات، متوقع نهاية يناير 2027. رصيدك محفوظ.</div>`);
}

async function dailyData(env, userId) {
  const today = dayKey();
  const row = await env.DB.prepare("SELECT * FROM daily_claims WHERE user_id=? AND claim_day=?").bind(userId, today).first();
  const streakRows = await env.DB.prepare("SELECT claim_day FROM daily_claims WHERE user_id=? ORDER BY claim_day DESC LIMIT 30").bind(userId).all();
  let streak = 0;
  const days = new Set((streakRows.results || []).map((r) => r.claim_day));
  for (let i = 0; i < 30; i++) {
    const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    if (days.has(d)) streak++; else break;
  }
  const surveys = await env.DB.prepare("SELECT COUNT(*) AS c FROM surveys WHERE user_id=? AND created_at >= ?").bind(userId, new Date(Date.now() - 86400000).toISOString()).first();
  return { claimedToday: !!row, streak, surveysToday: surveys.c || 0 };
}

function dailyPage(d) {
  const tasks = [
    { label: "افتح التطبيق النهاردة", done: d.claimedToday },
    { label: "خلّص استبيان واحد", done: d.surveysToday >= 1 },
    { label: "خلّص 3 استبيانات", done: d.surveysToday >= 3 },
  ];
  return shell("اليومي · MintKash", `
  <div class="nav"><a href="/app">الحساب</a><a href="/balance">الرصيد</a><a href="/discover">اكتشف</a><a class="on" href="/daily">اليومي</a></div>
  <div class="card">
    <div class="muted">ستريكك</div>
    <div class="balance">${d.streak} <span style="font-size:16px;color:var(--muted)">يوم</span></div>
    <p class="muted" style="margin-top:6px">كل يوم بتدخل فيه بيكمّل الستريك. لو فوّت يوم، بيرجع من الأول.</p>
    ${d.claimedToday
      ? `<div class="hint" style="margin-top:14px">استلمت مكافأة النهاردة. بكرة في مكافأة تانية.</div>`
      : `<form method="post" action="/api/daily"><button type="submit">استلم مكافأة النهاردة (${egp(DAILY_BONUS)} جنيه)</button></form>`}
  </div>
  <div class="card" style="margin-top:14px">
    <h3 style="font-size:15px;margin-bottom:10px">مهام النهاردة</h3>
    ${tasks.map((t) => `<div class="row"><span>${t.label}</span><b>${t.done ? "تم ✓" : "لسه"}</b></div>`).join("")}
  </div>`);
}

async function meData(env, userId) {
  const u = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(userId).first();
  const c = await env.DB.prepare("SELECT COUNT(*) AS c FROM surveys WHERE user_id=?").bind(userId).first();
  const refs = await env.DB.prepare("SELECT COUNT(*) AS c FROM users WHERE referred_by=?").bind(userId).first();
  const surveys = c.c || 0;
  const level = Math.floor(surveys / 5) + 1;
  const inLevel = surveys % 5;
  return { u, surveys, level, inLevel, refs: refs.c || 0, code: u.ref_code || ("MK" + String(userId).padStart(5, "0")) };
}

function mePage(m) {
  const pct = Math.round((m.inLevel / 5) * 100);
  return shell("حسابي · MintKash", `
  <div class="nav"><a href="/app">الحساب</a><a href="/balance">الرصيد</a><a href="/discover">اكتشف</a><a href="/daily">اليومي</a></div>
  <div class="card">
    <div class="muted">المستوى</div>
    <div class="balance">${m.level}</div>
    <div style="height:10px;background:#EEF3EF;border-radius:999px;margin:12px 0 6px;overflow:hidden">
      <div style="height:100%;width:${pct}%;background:linear-gradient(90deg,var(--mint),var(--mint-deep))"></div>
    </div>
    <p class="muted">${m.inLevel} من 5 استبيانات للمستوى اللي بعده · إجمالي ${m.surveys} استبيان</p>
  </div>
  <div class="card" style="margin-top:14px">
    <h3 style="font-size:15px;margin-bottom:8px">الإحالة</h3>
    <p class="muted">كودك: <b dir="ltr">${m.code}</b></p>
    <p class="muted" style="margin-top:6px">بتاخد ${REFERRAL_PCT}% من أرباح كل صديق بيدخل بكودك، مفيش مكافأة تسجيل.</p>
    <div class="row" style="margin-top:10px"><span>أصدقاء مسجلين</span><b>${m.refs}</b></div>
    <p class="muted" style="margin-top:10px;font-size:13px">مشاركة الكود بتفتح أول ما السحوبات تفتح، عشان نضمن إن الأرباح حقيقية.</p>
  </div>`);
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

  if (path === "/discover") {
    const userId = await readSession(env, request);
    if (!userId) return new Response(null, { status: 303, headers: { Location: "/signup" } });
    const filter = url.searchParams.get("f") || "all";
    return html(discoverPage(filter, await loadOffers(env, filter)));
  }

  if (path.startsWith("/offer/")) {
    const userId = await readSession(env, request);
    if (!userId) return new Response(null, { status: 303, headers: { Location: "/signup" } });
    const id = Number(path.split("/")[2]);
    const all = await loadOffers(env, "all");
    return html(offerPage(all.find((o) => Number(o.id) === id)));
  }

  if (path === "/balance" || path === "/daily" || path === "/me") {
    const userId = await readSession(env, request);
    if (!userId) return new Response(null, { status: 303, headers: { Location: "/signup" } });
    await ensureSchema(env.DB);
    if (path === "/balance") return html(balancePage(await balanceData(env, userId)));
    if (path === "/daily") return html(dailyPage(await dailyData(env, userId)));
    return html(mePage(await meData(env, userId)));
  }

  if (path === "/api/daily" && request.method === "POST") {
    const userId = await readSession(env, request);
    if (!userId) return json({ error: "unauthorized" }, 401);
    await ensureSchema(env.DB);
    const today = dayKey();
    const exists = await env.DB.prepare("SELECT id FROM daily_claims WHERE user_id=? AND claim_day=?").bind(userId, today).first();
    if (!exists) {
      await env.DB.batch([
        env.DB.prepare("INSERT INTO daily_claims(user_id,claim_day,amount,created_at) VALUES(?,?,?,?)").bind(userId, today, DAILY_BONUS, nowIso()),
        env.DB.prepare("INSERT INTO ledger(user_id,delta,kind,ref,created_at) VALUES(?,?,?,?,?)").bind(userId, DAILY_BONUS, "daily", today, nowIso()),
      ]);
    }
    return new Response(null, { status: 303, headers: { Location: "/daily" } });
  }

  if (path === "/signup") return html(signupPage());

  // static assets (landing page, terms, privacy)
  return env.ASSETS.fetch(request);
}
