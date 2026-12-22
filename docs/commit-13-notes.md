# Commit 13: ثبت درست ارسال‌های ردشده قبل از کلیک (open item 45)

**شاخه:** `arena/6462fb68-nova` از `main` در `2435713` (ادغام PR #12).

**هدف:** وقتی آداپتور پیام‌رسان قبل از کلیک ارسال را رد می‌کند (Safe Target Check رد شد، یا تأیید انسانی داده نشد)، پیام در Core «draft» بماند، نه «failed». هیچ‌کدام از این دو حالت پیام را نفرستاده است، پس `failed` ثبت نادرست بود (open item 45).

**وضعیت:** کد و تست کامل. فقط fixture و jsdom. **هیچ تست زنده‌ای روی حساب واقعی انجام نشد.**

## ۱. تغییرات

| فایل | تغییر |
|---|---|
| `src/core/errors.ts` | کلاس جدید `SendNotSentError` (زیرکلاس `HumanInterventionRequiredError`). معنی: آداپتور قبل از کلیک رد کرده و هیچ چیزی ارسال نشده است. |
| `src/adapters/common/dom-chat-adapter.ts` | `assertTarget()` و `beforeClick()` در یک `try` قرار گرفتند. اگر خطای `HumanInterventionRequiredError` بیاید، به `SendNotSentError` تبدیل می‌شود. خطاهای دیگر دست نخورده‌اند. |
| `src/core/orchestrator.ts` | وقتی `send()` خطای `RateLimitedError` یا `SendNotSentError` بدهد، پیام «draft» می‌شود. بقیهٔ خطاها همچنان «failed» هستند. |
| `tests/send-gate-core.test.ts` | ۴ تست (قبلی‌ها به‌روز شدند و یک تست جدید اضافه شد). |
| `docs/open-items.md` | ردیف ۴۵ بسته شد. |
| `docs/commit-11-notes.md` | اصلاحیهٔ بند open item 44 اضافه شد. |

**تغییر Core:** این Commit کد Core را تغییر داد (`orchestrator.ts` و `errors.ts`). Commit 12 این کار را نکرده بود. مدیر این تغییر را در گزینهٔ «Commit 13: رفع open item 45» انتخاب کرد.

## ۲. رفتار بعد از تغییر

- **تأیید Core بله، تأیید پیام‌رسان نه:** پیام «draft» می‌ماند. Task در `WAITING_FOR_USER` است. Core برای ادامه تأیید ارسال مجدد نمی‌خواهد؛ تأیید پیام‌رسان دوباره پرسیده می‌شود. با «بله» یک‌بار ارسال می‌شود.
- **چت اشتباه:** پرسش انسانی پرسیده نمی‌شود، پیام ساخته نمی‌شود، هیچ ارسالی نیست.
- **خطای ساده `HumanInterventionRequiredError` از `send()`:** همچنان «failed» است. دلیل: ممکن است ارسال انجام شده باشد، و مدیر باید بررسی کند.
- **محدودیت نرخ:** همچنان «draft» است (بدون تغییر).

## ۳. نتایج آزمون

| مورد | نتیجه |
|---|---|
| `npm run build` | بدون خطا |
| `npx --no-install tsc --noEmit --noUnusedLocals --noUnusedParameters` | بدون خطا |
| `npm test` (کل مجموعه) | **۳۶۰ از ۳۶۰** قبول |
| `tests/send-gate-core.test.js` | ۴ از ۴ قبول |

**جهش‌آزمایی (شکست عمدی روی `dist/`، سپس بازگردانی):**

| تغییر عمدی | نتیجه |
|---|---|
| حذف شاخهٔ `SendNotSentError` در `orchestrator.js` | تست شکست خورد (۱ شکست) |
| تبدیل `SendNotSentError` به خطای ساده در `dom-chat-adapter.js` | ۳ قبول، **۱ شکست** |
| بازگردانی فایل‌ها | ۴ از ۴ قبول |

## ۴. آنچه عمداً انجام نشد

- یک تغییر ناتمام دیگر (یک کمکی `selectorProblem` در `registry-snapshot.ts`) که هیچ مصرف‌کننده‌ای نداشت، برگردانده شد. این تغییر جزو Commit 13 نیست.

## ۵. محدودیت‌ها

- هیچ تست زنده‌ای انجام نشد.
- `SendApprovalPort` در Runner زنده وصل نشده است (open item 46). تا آن زمان پیام‌رسان‌ها ارسال نمی‌کنند.
- selectorهای Telegram، Rubika و Eitaa هنوز کالیبره نشده‌اند (open items 37 تا 39 و 43).
- تأیید دو مرحله‌ای (open item 42) همچنان لازم است. مدیر پس از چند تست پایدار می‌تواند آن را اختیاری کند.
