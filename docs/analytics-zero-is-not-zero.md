# عدّاد مش بيسجّل بيبان زي صفر زوار

٢٢ ديسمبر ٢٠٢٦.

## اللي حصل

`app.mintkash.com` اتنشر عليه بيكن Web Analytics الساعة ٨:٥٢. بعد ساعتين ونص،
العداد في الداشبورد لسه **٠ مشاهدة و٠ زيارة**.

الفحص بالترتيب:

1. **السطر في الصفحة موجود** — `app.mintkash.com/` و`/signup` و`mintkash.com/`،
   كلهم فيهم `cloudflareinsights` مرة واحدة، بالتوكن `cc17feb7…`.
2. **البيكن بيشتغل فعلًا** — في متصفح حقيقي: `beacon.min.js` اتحمّل، وفيه طلب
   رايح لـ`https://cloudflareinsights.com/cdn-cgi/rum`. الكود سليم، الإرسال بيحصل.
3. **الداشبورد** (Web Analytics، الحساب `8c551e84…`):

| الموقع | التنصيب | مشاهدات | زيارات |
|---|---|---|---|
| quickkit-a0d.pages.dev | JS snippet | ١ | ١ |
| mintkash.com | JS snippet | ٠ | ٠ |
| emtehanaty.com | **Automatic setup** | ٧١ | ٦٩ |
| yallarussi.com | JS snippet | ٠ | ٠ |

و`app.mintkash.com` **مش موجود كموقع في Web Analytics خالص**.

## الاستنتاج

**الموقع الوحيد اللي بيسجّل هو الوحيد اللي على Automatic setup.** التلاتة اللي
على JS snippet كلهم صفر — بما فيهم يالاروسي اللي ليها زوار. يعني الصفر مش صفر،
ده عدّاد مش بيسجّل (توكن قديم/مش مربوط بهوست، أو هوست مش متسجل).

## القاعدة

**صفر في Web Analytics مش دليل على صفر زوار** إلا لو الأربعة دول كلهم تمام:

1. السطر في الصفحة موجود.
2. الطلب لـ`cdn-cgi/rum` بيحصل فعلًا في متصفح.
3. فيه موقع في Web Analytics بيغطي **نفس الهوست** (مش الدومين الأب بس).
4. نوع التنصيب **Automatic setup** مش JS snippet.

ولو واحدة ناقصة: التقرير يقول **«مقدرناش نقيس»** مش «صفر». الفرق مش شكلي —
قرارات كتير بتتبني على الأرقام دي.

## الحل

الدومينات التلاتة على نيم سيرفرات Cloudflare ومفعّلة (proxied)، فـAutomatic
setup متاح لكلهم:

```
mintkash.com    217c7c16d325d3f28e303a73d86a64c9
yallarussi.com  6b74eef29a2a5b037eb82ba0ceed5944
emtehanaty.com  f8736e73beb3350b3d38fef9a5a12376
```

بس الـAPI token مالوش صلاحية RUM (`/accounts/{id}/rum/site_info/list` بيرجع
Authentication error)، فالتحويل بيحصل من الداشبورد.

**الترتيب الصح:** Automatic setup الأول، وبعد ما الأرقام تظهر، يتشال البيكن
اليدوي. مش العكس — عشان ما نبقاش عميانين في الفترة بينهم.
