# MintKash

منصة مكافآت مصرية: المستخدم بيجاوب استبيانات قصيرة من شركات أبحاث (عبر شبكات زي CPX Research) ويلعب ألعاب بسيطة، ويجمع رصيد بالجنيه، ويسحبه على **فودافون كاش** أو **إنستاباي** أو **كاش من فوري**. مفيش PayPal ومفيش بطاقة بنكية.

- صفحة الهبوط: https://mintkash.com
- التطبيق: https://app.mintkash.com
- نسخة احتياطية: https://mintkash-app.pages.dev

## حالة المشروع

نسخة أولى شغالة: تسجيل بكود على الإيميل، رصيد، طلب سحب مع مراجعة يدوية، لوحة إدارة. السحوبات **مقفولة** لحد أول تحصيل من شبكة الاستبيانات (متوقع نهاية يناير 2027)، والموقع بيقول ده صريح.

لسه ناقص:
- ربط حائط استبيانات CPX بعد موافقة الحساب، وتأكيد الـpostback بمفتاح الشبكة.
- إرسال الإيميل شغال دلوقتي من `contact@yallarussi.com` (دومين موثّق في Resend). لما `mintkash.com` يتوثّق في Resend نغيّر `EMAIL_FROM` لبريد عليه.
- Cloudflare Turnstile على التسجيل.
- ربط الدومين mintkash.com بالـPages.

## الملفات

| الملف | إيه فيه |
|---|---|
| `index.html` | صفحة الهبوط (عربي RTL) |
| `terms.html` / `privacy.html` | الشروط وسياسة الخصوصية |
| `_worker.js` | التطبيق كله: المسارات، الجلسات، الرصيد، السحب، لوحة الإدارة |
| `manifest.webmanifest` + `sw.js` + `icons/` | PWA: يتثبت على أندرويد من المتصفح |
| `db/schema.sql` | جداول D1 |

## التشغيل محليًا

محتاج Node 18+ و wrangler:

```bash
npm i -g wrangler
wrangler d1 create mintkash-db          # مرة واحدة
wrangler d1 execute mintkash-db --file=db/schema.sql
wrangler pages dev . --d1=DB=mintkash-db
```

بعدها افتح `http://localhost:8788`.

### المتغيرات

| الاسم | النوع | إيه فيه |
|---|---|---|
| `PAYOUTS_OPEN` | نص | `0` مقفول (الافتراضي)، `1` مفتوح |
| `DEV_SHOW_CODE` | نص | `1` يظهر كود الدخول على الشاشة (للتطوير فقط) |
| `EMAIL_FROM` | نص | المُرسل في Resend (دلوقتي `MintKash <contact@yallarussi.com>`) |
| `SESSION_SECRET` | سر | توقيع كوكي الجلسة |
| `ADMIN_TOKEN` | سر | دخول لوحة الإدارة `/admin?token=...` |
| `RESEND_API_KEY` | سر | إرسال أكواد الدخول |
| `TURNSTILE_SECRET` | سر | التحقق من Turnstile |
| `CPX_SECURE_KEY` | سر | تأكيد الـpostback من CPX |

المفاتيح **مش** بتتحط في الريبو ولا في الكود. بتتضاف في Cloudflare Pages → Settings → Variables and secrets.

## المسارات

- `GET /` صفحة الهبوط
- `GET /signup` أول شاشة للمستخدم الجديد: وعد + عينة سؤال + زرار واحد «ابدأ أول استطلاع»
- `GET /app` الحساب والرصيد وطلب السحب
- `POST /api/signup` · `POST /api/verify` · `POST /api/logout` · `POST /api/withdraw`
- `POST /api/cpx/postback` استقبال مكافأة من CPX (بتوقيع)
- `GET/POST /admin?token=` مراجعة السحوبات

## قواعد الفلوس

- المبالغ كلها متخزنة بالمليم (عدد صحيح)، والرصيد = مجموع حركات الـledger.
- الحد الأدنى للسحب 50 جنيه، السقف الشهري 2,000 جنيه.
- أول سحبة لكل حساب بتراجع يدويًا، ولازم الحساب يكون أقدم من 7 أيام وفيه 3 استبيانات.
- السحوبات بتفتح لما `PAYOUTS_OPEN=1`، وده بيحصل بعد أول تحصيل من الشبكة.

## مفتاح توقيع أندرويد

مفتاح التوقيع **مش** في الريبو، ومش في أي commit، ومش في أي ملف هنا.

- الـbase64 بتاع الملف متخزن كـsecret في Cloudflare Pages باسم `KEYSTORE_B64` (مشروع `mintkash`).
- كلمة سر الـkeystore متخزنة في الـvault، مش في الكود ولا في الريبو.
- alias المفتاح: `mintkash`.

لو المفتاح ضاع، مفيش تحديث للتطبيق تاني لنفس الحزمة. أي حد بياخد المشروع ده محتاج يعمل مفتاحه الخاص:

```bash
keytool -genkeypair -keystore release.jks -alias mintkash \
  -keyalg RSA -keysize 2048 -validity 10950
```

## الرخصة

MIT — شوف `LICENSE`.
