# Commit 17: یکسان‌سازی همهٔ Recoveryها (بستن ردیف ۵۲)

**شاخه:** `opencode/commit-17-nova` از `main` در `48fa636` (ادغام PR #16).
**وضعیت:** کد و تست کامل. **بدون تست زنده**؛ Runner روی Chrome واقعی اجرا نشده است (ردیف ۴۹).

**یادداشت:** Arena به سقف مصرف روزانه رسید، پس این Commit را OpenCode (در نقش جایگزین کدنویس) نوشت و ChatGPT و Gemini بازبینی می‌کنند. تصمیم را ChatGPT در بازبینی PR #16 داده است.

## ۱. تصمیم و اجرا

نقل تصمیم ChatGPT:
«مسیر `recoverOnError` نیز مانند `recover()` بعد از بازیابی باید به `WAITING_FOR_USER` ختم شود و هرگز ارسال را به‌صورت خودکار ادامه ندهد. هیچ Recovery نباید مستقیماً منجر به ادامهٔ ارسال شود.»

تغییر در `src/core/orchestrator.ts` → `recoverOnError(adapter, phase, approvalOf, operation)` (فقط مسیر write و send؛ `readLastReply` دست نخورد):

| خطای write یا send | رفتار جدید |
|---|---|
| `RateLimitedError` | refusal است، نه صفحهٔ خراب: `recover()` صدا زده نمی‌شود؛ retry داخل hop و صف مثل قبل است (توقف `RATE_LIMITED` با `retryAfterMs`). |
| `HumanInterventionRequiredError` (شامل `SendNotSentError`) | `recover()` تلاش می‌شود، تأیید پیام مصرف می‌شود، خود خطا با همان نوع و پیام دوباره پرتاب می‌شود. پس `SendNotSentError` همچنان پیام را `draft` نگه می‌دارد (Commit 13) و خطای انسانی ساده `WAITING_FOR_USER` می‌شود. |
| `TransientError` | `recover()` تلاش می‌شود، تأیید پیام مصرف می‌شود، سپس hop با `HumanInterventionRequiredError` تمام می‌شود ⇒ `WAITING_FOR_USER`. در همان hop دوباره write/send نمی‌شود. اگر خطا در **write** بوده، پیام `draft` می‌ماند؛ اگر در **send** بوده، پیام `failed` می‌ماند (ممکن است ارسال شده باشد) و resume از مسیر تأیید resend می‌رود. |
| هر خطای دیگر (مثلاً `AdapterDegradedError`) | `recover()` تلاش می‌شود، تأیید پیام مصرف می‌شود، خطا بدون تغییر پرتاب می‌شود (FAILED مثل قبل). |

- **مصرف تأیید:** هر بار `recover()` صدا زده شود، `Store.spendSendApproval(messageId)` تأیید آن پیام را مصرف می‌کند (همان قاعدهٔ گیت Commit 16). نتیجه: بعد از resume در غیر Draft Mode دوباره `ApprovalPort` پرسیده می‌شود و در Draft Mode تأیید پیش‌نویس تازه لازم است. اگر `recover()` خودش هم شکست بخورد، همان‌طور مصرف می‌شود.
- **`withRetry`:** دیگر بعد از `recover()` عملیات write/send را تکرار نمی‌کند، چون خطای گذرا تبدیل به `HumanInterventionRequiredError` می‌شود که retryable نیست. `RateLimitedError` همچنان retry می‌شود و backoff در `tryReadReply` (`readLastReply`) دست نخورده باقی ماند.
- اگر `recover()` شکست بخورد، دلیل توقف شامل `recovery failed: <پیام>` است و Task همچنان `WAITING_FOR_USER` می‌ماند، نه `FAILED`.

## ۲. فایل‌های تغییرکرده

| فایل | تغییر |
|---|---|
| `src/core/orchestrator.ts` | `recoverOnError(adapter, phase, approvalOf, operation)`؛ `RateLimitedError` بدون برگشت‌به‌عقب؛ `TransientError` → `WAITING_FOR_USER`؛ مصرف تأیید؛ به‌روزرسانی فراخوانی‌های write و send |
| `tests/orchestrator.test.ts` | بازنویسی ۳ تست قدیمی (transient send → توقف و resume با تأیید تازه؛ failed-send با kind=degraded؛ write ناموفق → توقف و resume) + `recover=0` در تست‌های rate limit |
| `tests/router.test.ts` | بازنویسی ۲ تست مسیر resend: توقف بعد از اولین خطای گذرا، سپس تأیید resend / تأیید تازه؛ استفادهٔ مجدد از تأیید مصرف‌شده ممنوع |
| `tests/chatgpt-adapter.test.ts` | تست transient send → توقف بدون کلیک دوم؛ تست backoff روی `readLastReply` (نه write) |
| `tests/recovery-error-path.test.ts` (جدید) | ۵ تست: write گذرا در Draft Mode و تأیید تازه؛ send گذرا در Draft Mode و تأییدهای تازه (resend + draft)؛ مصرف تأیید قبل از خطای write؛ شکست `recover()`؛ rate limit بدون `recover()` |
| `docs/commit-17-notes.md` (جدید) | همین فایل |
| `docs/release-notes.md` (جدید) | ثبت breaking change نسخهٔ `CONTRACT_VERSION = 2.0.0` (Commit 16) طبق شرط ChatGPT در بازبینی PR #16 + خلاصهٔ Commit 17 |
| `docs/open-items.md` | ردیف ۵۲ بسته شد؛ سرصفحه به‌روز |

## ۳. نتیجه‌ها

| مورد | نتیجه |
|---|---|
| `npm run build` | بدون خطا |
| strict typecheck (`--noUnusedLocals --noUnusedParameters`) | بدون خطا |
| تست‌های هدفمند (recovery-error-path، orchestrator، router، chatgpt-adapter) | **۶۱ از ۶۱** |
| کل مجموعه (`node --test dist/tests/*.test.js`) روی Windows | **۴۵۳ از ۴۵۸**؛ ۵ شکست فقط محیط ویندوزی است و به این Commit ربط ندارد: چهار EPERM در پاک‌کردن پوشهٔ موقت (`e2e`، `emergency-stop`، `multisite`، `multisite-messengers`) و تست owner-only فایل کلید در `providers` (chmod روی Windows اعمال نمی‌شود). دقیقاً همین ۵ مورد پیش از تغییرات هم شکست می‌خوردند. روی لینوکس انتظار ۴۵۸ از ۴۵۸ است. |
| تعداد کل تست‌ها | ۴۵۳ → ۴۵۸ (+۵ تست جدید؛ ۵ تست موجود بازنویسی شد) |

### جهش‌آزمایی (تغییر عمدی در `dist/src/core/orchestrator.js`، سپس build دوباره)

| تغییر عمدی | نتیجه |
|---|---|
| پرتاب دوبارهٔ `TransientError` (بازگشت به retry خودکار) | ۹ تست شکست |
| صدا زدن `recover()` برای `RateLimitedError` هم | ۴ تست شکست |
| مصرف نکردن تأیید در `recoverOnError` | ۳ تست شکست |
| صدا نزند `recover()` وقتی خطایی رخ می‌دهد | ۷ تست شکست |

پس از بازگردانی و build دوباره: ۶۱ از ۶۱ هدفمند سبز.

## ۴. آنچه انجام نشد (عمدی)

- هیچ تست زنده، ارسال واقعی، Login، Import Contact یا Upload File (ردیف‌های ۴۹–۵۱).
- تغییر در گیت عملیاتی `checkOperational` یا قرارداد و نسخهٔ آن (`CONTRACT_VERSION` همان `2.0.0`).
- تغییر در رفتار `SendNotSentError` (Commit 13) یا تأیید resend (Commit 5).

## ۵. گام‌های بعد

1. بازبینی ChatGPT (اولویت) و Gemini و ادغام PR #17.
2. تصمیم مدیر دربارهٔ اجرای `validate`/کالیبراسیون روی Chrome واقعی و اولین تست End-to-End واقعی (ردیف‌های ۴۹، ۵۰، ۵۱).
