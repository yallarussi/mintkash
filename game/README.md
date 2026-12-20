# الألعاب

كل لعبة ملف HTML واحد، مفيش build step. الوركر بيخدمها من `/game/<slug>` وبيحقن
`window.MK_GAME` + سكربت الجولة قبل `</head>` (شوف `gameBoot()` في `_worker.js`).

| الملف | اللعبة | المصدر |
|---|---|---|
| `motaharrak.html` | متحركش | مكتوبة عندنا (CrazyGames lane) |
| `reaction.html` | رد فعل | مكتوبة عندنا |
| `shift-change.html` | Shift Change | نسخة GameDistribution من `yallarussi/shift-change` (المسار `gd/`) |
| `snareway.html` | Snareway | نسخة GameDistribution من `yallarussi/ops` (المسار `games/trap-course-gd/`) |
| `full-tray.html` | Full Tray | **المصدر المستعاد** — مفيش source control ليها قبل كده؛ الملف المنشور على `tray-rush-7t9.pages.dev/gd/` هو اللي اتحفظ هنا |

## ليه نسخة GameDistribution مش نسخة CrazyGames
نسخ CrazyGames بتنادي `SDK.init()` وقت التشغيل؛ بره دومينهم بتفضل تحاول حوالي 7 ثواني
وبتعمل طلب خارجي مع كل تحميل، وعلى localhost بتدخل dev mode وتطلع إعلانات تجريبية.
نسخ GD مفيهاش كود CrazyGames، وبتعرض إعلان بس لو `gdsdk` موجود — ومش موجود جوه التطبيق.

## التعريب (نسخة واحدة، لغتين)
كل ملف لعبة فيه بلوك `<script id="mk-l10n">` أول `<head>`: قاموس من الإنجليزي للعربي
+ `tr()` بيترجم نص الـ DOM وأي نص اللعبة بتحطه بعدين و`fillText` على الكانفس.
اللغة بتيجي من `window.MK_GAME.lang` (الوركر بيبعتها من كوكي اللغة)، و`?lang=en`
أو `?lang=ar` بتشتغل لما تفتح الملف مباشرة. مفيش build تاني ومفيش نسخة تانية من اللعبة.

قواعد لازم تتكرر مع أي لعبة جديدة:
- **العربي ملهوش letter-spacing.** أي تباعد حروف في CSS بيتلغي في RTL، وفونت عربي
  صريح لازم يتحدد (`Cairo`, `Noto Sans Arabic`) وإلا المتصفح بيسقط على فونت مش عربي.
- **الكانفس مش بيتوارث dir.** النص المرسوم بـ `fillText` بيتترجم في نفس المكان،
  فلو الجملة أطول من الأصل بتبان مقصوصة — اتأكد بعينك من الشاشة.
- **الاختبار في متصفح headless:** لوب الرسم في الألعاب مش بيتحرك غير لما فريمات
  تتولد فعلًا. سكربت بيستنى بـ sleep بس هيشوف لعبة متجمدة؛ لازم "يضخ" فريمات
  (screenshot في كل خطوة) عشان الجولة تمشي.
