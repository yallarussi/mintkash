# مصدر قسم «الأدلة» على mintkash.com

الصفحات الثمانية تحت `https://mintkash.com/guides/` بتتولد من الملفات دي.

- `build.py` — فيه بلوك `NUMBERS` واحد: كل رقم في كل صفحة بيتولد منه. مفيش رقم مكتوب بالإيد في نص الصفحة.
- `pages/*.html` — نص كل صفحة، فيه مكان للأرقام بشكل `{{NAME}}`.
- `changes-home.json` / `changes-pages.json` — كل جملة اتغيرت في الصفحات القديمة (قبل/بعد)، للسجل.

## إعادة التوليد

```bash
# 1) حط نسخة الموقع الحيّة في /tmp/site (index.html, faq/, terms/, assets/ ...)
# 2) عدّل الرقم في NUMBERS لو القاعدة اتغيرت
python3 docs/guides/build.py            # يكتب /tmp/site/guides/*
# 3) انشر /tmp/site على مشروع Pages باسم mintkash
```

لما حائط الاستبيانات يفتح: الرقم في `NUMBERS` بيتغير، الصفحات بتتولد تاني، والنشر بيتم. مفيش نص بيتعدل بالإيد.
