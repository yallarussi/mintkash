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
