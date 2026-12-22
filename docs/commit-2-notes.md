# Commit 2 — قراردادهای کامل، خطاهای استاندارد و نسخه‌بندی

سند مشخصات: [`product-spec-v0.1.md`](./product-spec-v0.1.md) · یادداشت Commit 1: [`commit-1-notes.md`](./commit-1-notes.md) · موارد باز: [`open-items.md`](./open-items.md)

این Commit به دستور مدیر تعریف شد: قراردادهای کامل، خطاهای استاندارد، تست مستقل `capabilityCheck()`، نسخه‌بندی قرارداد و یکسان‌سازی نام Eventها. **هیچ مرورگر، حساب یا سایت واقعی لمس نمی‌شود.**

---

## ۱. چه چیزی اضافه یا تغییر کرد

| فایل | تغییر |
|---|---|
| `src/core/contracts.ts` | `CONTRACT_VERSION = '1.0.0'`؛ `contractVersion` روی `SiteAdapter` و `Capability`؛ `Provider` (تماس با مدل، جدا از سایت)؛ `ContactAdapter` (فقط قرارداد)؛ `WorkflowEngine` با `RelayHop`، `CreateTaskOptions`، `RunResult` |
| `src/core/errors.ts` (جدید) | `AdapterDegradedError`، `RateLimitedError`، `HumanInterventionRequiredError` و `isRetryable()` |
| `src/core/orchestrator.ts` | `implements WorkflowEngine`؛ دروازه نسخه قرارداد؛ خطای استاندارد به‌جای متن آزاد؛ تشخیص خطا در `run()`؛ `withRetry` فقط خطاهای قابل‌تکرار را تکرار می‌کند |
| `src/core/events.ts` | یک فهرست نام Event (`NOVA_EVENT_NAMES`)؛ ترتیب رسمی در کامنت؛ `AdapterReady` همراه `contractVersion` |
| `src/core/mock/mock-site-adapter.ts` | `contractVersion`؛ `failOn.kind` برای تزریق هر نوع خطای استاندارد |
| `src/core/mock/mock-provider.ts` (جدید) | Provider ساختگی برای تست قرارداد |
| `tests/contracts.test.ts` (جدید) | خطاهای استاندارد، نسخه قرارداد، جداسازی Contact، `WorkflowEngine`، Provider، فهرست Eventها |
| `tests/capability.test.ts` (جدید) | `capabilityCheck()` مستقل: فقط خواندن، آداپتور آماده و خراب، نسخه ناسازگار، `contractVersion` در Event |
| `tests/orchestrator.test.ts` | خطای degraded بدون تکرار؛ human پاز؛ rate limit با تکرار و سپس انتظار؛ ترتیب کامل Eventها؛ آداپتور دوم که از روی قرارداد نوشته شده |
| `tests/architecture-guard.test.ts` | هسته هیچ import از Playwright/Puppeteer/CDP ندارد و `__ngContext__`/`appImManager` در آن نیست |

---

## ۲. قرارداد و خطاها

- **`SiteAdapter`**: فقط چت. `contractVersion` در کنار `version` (نسخه پیاده‌سازی). `capabilityCheck()` فقط می‌خواند و هرگز نمی‌نویسد یا ارسال نمی‌کند.
- **خطاها و رفتار Orchestrator**

| خطا | معنی | رفتار |
|---|---|---|
| `AdapterDegradedError` | صفحه یا locatorها تغییر کرده‌اند؛ نسخه قرارداد ناسازگار است | بدون تکرار؛ Task `FAILED`؛ حلقه متوقف |
| `RateLimitedError` | سایت محدود کرده | تکرار با backoff (یا `retryAfterMs`)؛ اگر ادامه داشت `WAITING_FOR_USER` |
| `HumanInterventionRequiredError` | فقط انسان می‌تواند ادامه دهد (کپچا، ورود) | بدون تکرار؛ `WAITING_FOR_USER` |
| خطای ساده (شبکه و…) | گذرا | تکرار تا `maxAttempts` (مثل قبل) |

- **دروازه نسخه**: اگر `capability.contractVersion` با `CONTRACT_VERSION` برابر نباشد، آداپتور پیش از هر نوشتن رد می‌شود (`AdapterDegradedError`).
- **`Provider`** و **`ContactAdapter`** فقط قرارداد هستند. `ContactAdapter` در v0.1 پیاده‌سازی نمی‌شود؛ تست نوع‌ها ثابت می‌کند یک آداپتور چت، `ContactAdapter` نیست.
- **`WorkflowEngine`**: Orchestrator آن را پیاده‌سازی می‌کند. بقیهٔ سیستم فقط به همین قرارداد وابسته است.

---

## ۳. نام Eventها (یک مجموعه برای کل پروژه)

ترتیب رسمی یک رله (هر hop):

```
TaskCreated
  MessageQueued -> AdapterReady -> MessageSent -> ReplyReceived   (برای هر hop)
RouteCompleted -> TaskCompleted
```

- hop که قبلاً تحویل شده: `MessageSkipped` به جای ارسال.
- توقف: `TaskWaitingForUser`؛ خطا: `TaskFailed`.
- نام‌های پیشنهادی ChatGPT به این شکل نگاشت شد: `AdapterStarted` = `AdapterReady`، `Completed` = `TaskCompleted`. **تأیید ChatGPT لازم است.**

تست «the full relay emits the canonical event order» این ترتیب را قفل می‌کند.

---

## ۴. شروط ChatGPT برای Commit 2

| شرط | وضعیت |
|---|---|
| تست ترتیب Eventها | ✅ `the full relay emits the canonical event order` |
| تست `capabilityCheck()` برای آداپتورها | ✅ `tests/capability.test.ts` (آماده، خراب، نسخه ناسازگار) |
| نسخه‌بندی `adapterVersion` / `contractVersion` | ✅ هر دو در قرارداد، Capability، Audit و Event |

## ۵. معیار پذیرش Gemini برای Commit 2 (پیوست الف)

| بند | وضعیت |
|---|---|
| Unit Test امضای متدها و خطاهای استاندارد | ✅ `tests/contracts.test.ts` (کامپایل نوع‌ها + خطاها) |
| تفکیک قرارداد چت از مخاطبین | ✅ `ContactAdapter` جدا؛ تست `@ts-expect-error` |
| هسته بدون playwright / cdp / `__ngContext__` / `appImManager` | ✅ `architecture-guard.test.ts` |
| جایگزینی آداپتور بدون تغییر Orchestrator | ✅ تست `PlainAdapter` (پیاده‌سازی دوم از روی قرارداد) |
| AdapterDegraded و توقف حلقه | ✅ |

## ۶. بازبینی Commit 1 که در این Commit بسته شد

- پیام‌های خطای Capability حالا با پیشوند `AdapterDegradedError:` ثبت می‌شوند (قبلاً متن ساده بود).
- `run()` برای خطاهای استاندارد دیگر همه‌چیز را `FAILED` نمی‌کند.
- `{{prev}}`، resume، `failed`، `recover()` و اتصال یکتا همچنان همان‌هایی هستند که در Commit 1 تأیید شدند.

## ۷. آنچه در این Commit عمداً نیست

- Router و صف نوبت پیشرفته، Notification واقعی (هنوز callback ساده است)، ارسال دستی تأییدشده برای `failed` (در Commit 5 با UI).
- پیاده‌سازی ContactAdapter و Provider واقعی.
- هر آداپتور واقعی (Commit 3 و 4).

## ۸. نتیجه تست‌ها

`npm test` → ۵۲ تست، ۵۲ سبز، ۰ شکست.
`npm run demo` → کامل، `COMPLETED`.
