# Nova

دستیار شخصی مرورگر: رلهٔ پیام بین هوش مصنوعی‌ها، کار با سایت‌ها از طریق آداپتور، و نظارت انسان در حلقه.

- **سند مشخصات:** [`docs/product-spec-v0.1.md`](docs/product-spec-v0.1.md)
- **یادداشت Commit 1:** [`docs/commit-1-notes.md`](docs/commit-1-notes.md)
- **Pull Request:** [#1](https://github.com/jamalnazari/nova/pull/1)

## وضعیت

`v0.1` در حال ساخت است. Commit 1 (قراردادها، State Machine، آداپتور ساختگی و Audit Trail) در `main` است. Commit 2 (قراردادها کامل، خطاهای استاندارد، نسخه‌بندی قرارداد) در `main` است. Commit 3 (کنترلر CDP روی Chrome نصب‌شده، Session Guard، مدیریت تب) در این branch است و فقط با Chrome ساختگی تست شده؛ تست زنده فقط با اجازهٔ مدیر.
هیچ مرورگر یا حساب واقعی در این مرحله لمس نمی‌شود — همه‌چیز روی Mock اجرا می‌شود.

## ساختار

```
src/core/     هسته: قراردادها، خطاهای استاندارد، ماشین حالت، ذخیره‌سازی، Audit Trail، Orchestrator
src/core/mock/  آداپتور، مرورگر و Provider ساختگی (جایگزین Chrome تا Commit 3)
src/browser/  کنترلر Chrome از طریق CDP و Session Guard (Commit 3)
src/cli.ts    دموی خط فرمان
tests/        تست‌ها با node:test
docs/         سند مشخصات و یادداشت هر Commit
```

## اجرا

```bash
npm install
npm test        # تست‌ها
npm run demo    # یک رلهٔ کامل روی آداپتورهای ساختگی + Audit Trail
npm run browser-demo  # فهرست تب‌ها و ۲۰ خط آخر یک تب مجاز (نیاز به Chrome با CDP)
```

## اصول

- هسته به Playwright وابسته نیست؛ مرورگر فقط یک آداپتور است.
- هر ارسال به تأیید انسان نیاز دارد (Draft Mode).
- هیچ پیامی دوبار ارسال نمی‌شود (`correlation_id` + هش محتوا).
- Audit Trail از روز اول؛ کلید و دادهٔ شخصی هرگز در لاگ یا مخزن نمی‌ماند.
- ریسک اتوماسیون DOM روی ChatGPT/Gemini/Arena توسط مدیر پروژه آگاهانه پذیرفته شده است (سند، بخش ۶.۱).
