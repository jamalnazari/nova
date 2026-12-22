# Commit 1 — قراردادها، State Machine، Mock Adapter و Audit Trail

سند مشخصات: [`product-spec-v0.1.md`](./product-spec-v0.1.md) · PR: [#1](https://github.com/jamalnazari/nova/pull/1)

این یادداشت می‌گوید Commit 1 چه چیزی ساخته، چطور تست شده و چه چیزی به Commit بعدی‌ها مانده است.

---

## ۱. چه چیزی ساخته شد

| فایل | نقش |
|---|---|
| `src/core/contracts.ts` | همهٔ قراردادها: `TaskState`، `Task`، `Message`، `RouteStep`، `BrowserController`، `SiteAdapter`، `Capability`، `LocatorRegistry`، `ApprovalPort`، `NotificationPort` |
| `src/core/state-machine.ts` | ماشین حالت با گذارهای معتبر و `InvalidTransitionError` |
| `src/core/store.ts` | ذخیره‌سازی SQLite در حالت WAL: `tasks`، `route_steps`، `messages`، `task_events`، `audit_log` + مهاجرت‌های رو به جلو |
| `src/core/audit.ts` | Audit Trail؛ هر payload پیش از نوشتن در دیسک **پاک‌سازی (redact)** می‌شود |
| `src/core/redact.ts` | پنهان‌کردن کلیدها، ایمیل و شماره‌های تلفن از لاگ متنی |
| `src/core/events.ts` | Event Bus رویدادمحور با چرخهٔ `MessageQueued → AdapterReady → MessageSent → ReplyReceived → RouteCompleted` |
| `src/core/orchestrator.ts` | Workflow Engine: صف نوبت، idempotency، تأیید انسان، retry، pause/resume، retry دستی |
| `src/core/approval.ts` | `AutoApprove`، `DenyApprove`، `RecordingApproval` |
| `src/core/mock/mock-site-adapter.ts` | آداپتور ساختگی با پاسخ‌های اسکریپت‌شده، تزریق خطا و `capabilityCheck` |
| `src/core/mock/mock-browser-controller.ts` | مرورگر ساختگی (جایگزین موقت Chrome) |
| `src/cli.ts` | دمو: یک رلهٔ دو مرحله‌ای روی آداپتورهای ساختگی |
| `tests/*.test.ts` | ۲۰ تست با `node:test` |

**پشته:** TypeScript + Node 22 بدون وابستگی runtime (SQLite از خود Node: `node:sqlite`، تست با `node:test`).
Playwright در Commit 3 اضافه می‌شود و تا آن لحظه **هیچ** وابستگی مرورگری وجود ندارد.

---

## ۲. اجرا

```bash
npm install
npm test          # ۲۰ تست
npm run demo      # یک رلهٔ کامل روی آداپتورهای ساختگی + نمایش Audit Trail
```

خروجی `npm run demo` شامل ترتیب رویدادها، خلاصهٔ وضعیت Task، Audit Trail کامل، تعداد پیام‌های ذخیره‌شده و تأیید `journal_mode = wal` است.

---

## ۳. نگاشت به ۸ قانون ChatGPT

| # | قانون | وضعیت | کجا |
|---|---|---|---|
| ۱ | Core به Playwright وابسته نباشد | ✅ | `src/core` هیچ import مرورگری ندارد؛ تست `architecture-guard.test.ts` جلوی بازگشت آن را می‌گیرد |
| ۲ | Orchestrator رویدادمحور باشد | ✅ | `src/core/events.ts` + `NovaEventBus`؛ تست ترتیب رویدادها را تثبیت می‌کند |
| ۳ | عملیات اثرگذار idempotent باشد | ✅ | کلید `(correlation_id, content_hash, to_id)` روی `messages`؛ پیام تکراری هرگز ارسال نمی‌شود |
| ۴ | قرارداد مشترک SiteAdapter | ✅ | `src/core/contracts.ts` → `SiteAdapter` با `connect / capabilityCheck / isReady / write / send / readLastReply / recover` |
| ۵ | جداسازی Locatorها | ✅ | `LocatorRegistry` مستقل از منطق آداپتور؛ رجیستری نسخه‌بندی‌شده در Commit 4 پر می‌شود |
| ۶ | Audit Trail از روز اول | ✅ | `audit_log` + `AuditTrail`؛ هر گام رله ثبت می‌شود |
| ۷ | عدم ذخیرهٔ Secret در ریپو یا لاگ | ✅ | `redact.ts` + تست‌های redaction + تست «کلید hardcode نشده» |
| ۸ | Mock Adapter قبل از تست واقعی | ✅ | Commit 1 فقط Mock است؛ هیچ مرورگر یا حساب واقعی لمس نمی‌شود |

## ۴. نگاشت به چک‌لیست Gemini (پیوست الف سند)

متن کامل چک‌لیست در پیوست الف سند آمده است. وضعیت Commit 1 در برابر بندهای مربوط:

| بند | وضعیت | توضیح |
|---|---|---|
| WAL و هم‌زمانی بدون `database is locked` | ✅ | دو فرایند نویسنده و یک خواننده روی یک فایل WAL؛ تست `two processes write to the same WAL database…` |
| Idempotency با `correlation_id` و هش محتوا | ✅ | تست `idempotency: the same (correlationId, contentHash, toId) is stored once` |
| قطع ناگهانی و resume | ✅ | تست `a crash in the middle of a send resumes without sending the message twice`: پس از ارسال و قبل از ثبت، دیتابیس بسته می‌شود؛ بار بعد پیام دوباره ارسال نمی‌شود |
| گذارهای مجاز State Machine | ✅ | تست‌های `state-machine.test.ts` |
| نبود داده خام مخاطب در لاگ/مدل | ⚠️ جزئی | `redact.ts` شماره و ایمیل را پاک می‌کند؛ اسکیمای اکسل در v0.1 وجود ندارد |
| خطاهای استاندارد `AdapterDegraded`، `RateLimited`، `HumanInterventionRequired` | ❌ | هنوز در `contracts.ts` تعریف نشده‌اند → Commit 2 |
| تفکیک قرارداد چت‌بات از مخاطبین | ✅ جزئی | قرارداد ContactAdapter وجود ندارد (v0.2) |
| `capability_check` و نسخه‌بندی آداپتور | ✅ | `capabilityCheck()` + `adapterVersion` + `domVersion` در Audit |

**باقی‌مانده برای Commit 2 (طبق شرط ChatGPT):** تعریف خطاهای استاندارد `AdapterDegraded`، `RateLimited`، `HumanInterventionRequired`؛ تست مستقل `capabilityCheck()` برای هر آداپتور؛ `contractVersion` در کنار `adapterVersion`؛ و تست ترتیب Eventها با نام‌های یکسان (نام‌های فعلی: `MessageQueued → AdapterReady → MessageSent → ReplyReceived → RouteCompleted`).

**نتیجه اجرای تست‌ها:** در زمان بازبینی Commit 1 (۲۲ تست) — نتیجهٔ به‌روز در بخش ۷.

## ۵. رفتارهای مهم که تست شده‌اند

1. **ترتیب رویدادها** رله دقیقاً همان چرخهٔ توافق‌شده است.
2. **پیام دوباره ارسال نمی‌شود**: اجرای دوبارهٔ یک Task تمام‌شده هیچ ارسالی انجام نمی‌دهد؛ در صورت خرابی در میانه، hop‌های موفق در `retry()` **رد می‌شوند** (`MessageSkipped`) و فقط hop باقی‌مانده ارسال می‌شود.
3. **قطع اتصال باعث ارسال مجدد نمی‌شود**: اگر پیام ارسال شده باشد ولی پاسخی نیاید، Task در `WAITING_FOR_USER` می‌ماند و از مدیر کمک می‌خواهد.
4. **Human-in-the-loop**: هر ارسال از `ApprovalPort` عبور می‌کند؛ رد کردن، Task را متوقف می‌کند و چیزی ارسال نمی‌شود.
5. **DOM خراب** (capability check ناموفق) Task را `FAILED` می‌کند و خطا در Audit Trail ثبت می‌شود.
6. **خطای گذرا** با backoff دوباره تلاش می‌شود.
7. **Resume**: Task و مسیر آن در SQLite ذخیره می‌شوند، پس یک نمونهٔ جدید Nova همان Task را ادامه می‌دهد.
8. **حریم خصوصی**: کلید، ایمیل و شمارهٔ تلفن هرگز در Audit Trail به‌صورت خام نوشته نمی‌شوند.

---

## ۶. انحراف‌های کوچک نسبت به سند (برای تأیید ChatGPT و Gemini)

1. **ترتیب Commitها** طبق جمع‌بندی تیم عوض شد (قرارداد و State Machine اول، Mock بعد). Commit 1 مطابق دستور مدیر شامل Mock Adapter و Audit Trail هم هست، یعنی بخشی از Commit 2 سند از قبل آمده است.
2. **`correlation_id` روی `tasks` دیگر یکتا نیست** و ستون `attempt` اضافه شد. دلیل: Task خراب باید قابل `retry` باشد بدون اینکه پیام‌های موفق دوباره ارسال شوند. یکتایی واقعی روی `messages` باقی است.
3. **`FAILED` میان‌بار** است: `retry(taskId)` یک تلاش جدید با همان `correlation_id` و همان مسیر می‌سازد؛ hop‌های تحویل‌شده رد می‌شوند.
4. **Migration**: جدول `tasks` در نسخه‌های قبلی `UNIQUE(correlation_id)` داشت و در `migrate()` بازسازی می‌شود.

---

## ۷. کارهای باقی‌مانده (Commit 2..5)

- **Commit 2**: تکمیل Orchestrator (صف چندعضوی، rate limit، `WAITING_FOR_USER` با اعلان واقعی) و آداپتورهای ساختگی بیشتر.
- **Commit 3**: `PlaywrightBrowserController` روی Chrome نصب‌شده با CDP + مدیریت تب (بدون ارسال پیام).
- **Commit 4**: `ChatGPTAdapter` واقعی + `LocatorRegistry` نسخه‌بندی‌شده + `capabilityCheck` روی DOM واقعی.
- **Commit 5**: آداپتورهای Gemini و Arena + رلهٔ کامل + تست زنده با اجازهٔ مدیر.

## ۷. اصلاحات پس از بازبینی خط‌به‌خط Gemini (store.ts)

| ایراد | وضعیت | تغییر |
|---|---|---|
| FOREIGN KEY صریح روی `route_steps`، `messages`، `task_events` | ✅ | `REFERENCES tasks (id)`؛ تست «child rows must point at an existing task» |
| `nextAttempt()` غیراتمیک | ✅ | `MAX(attempt)+1` داخل `Store.transaction()` (`BEGIN IMMEDIATE`)؛ ساخت Task در Orchestrator یک تراکنش است؛ Eventها پس از Commit منتشر می‌شوند |
| redact نشدن payload در `task_events` | ✅ | `appendEvent` از `redactObject` استفاده می‌کند؛ تست «event payloads are redacted» |
| `JSON.parse` خراب کل `listAudit` را می‌اندازد | ✅ | ردیف خراب به `{ unreadable: true }` تبدیل می‌شود؛ تست «one damaged audit row» |
| `findMessage` و attempt برای گزارش | ✅ | `listMessagesByCorrelation()` با attempt؛ `findMessage` برای idempotency بدون تغییر |
| مهاجرت `tasks_migrated` بدون تراکنش | ✅ | بازسازی در `transaction()` با `foreign_keys = OFF` و برگشت کامل در خطا |

**باگ کشف‌شده هنگام تست:** ایندکس `(correlation_id, attempt)` قبل از مهاجرت ساخته می‌شد و روی دیتابیس قدیمی (بدون ستون `attempt`) خطا می‌داد. ایندکس اکنون بعد از `migrate()` ساخته می‌شود. تست «legacy database» این مسیر را پوشش می‌دهد.

**نکته:** دیتابیس‌های ساخته‌شده با ساختار قبل از این Commit، FOREIGN KEY ندارند؛ migration قدیمی FKها را اضافه نمی‌کند. دیتابیس دمو (`data/`) در `.gitignore` است و در صورت نیاز دوباره ساخته می‌شود.

**نتیجه تست‌ها:** `npm test` → ۲۸ تست، ۲۸ سبز، ۰ شکست.

## ۸. تکمیل Commit 1 پس از تأیید نهایی Gemini

| بند Gemini | وضعیت | تغییر |
|---|---|---|
| `{{prev}}` همه‌جانبه جایگزین شود | ✅ | `replaceAll`؛ تست «{{prev}} is replaced everywhere» |
| resume با previousReply درست | ✅ | hopهای موفق با reply ذخیره‌شده برمی‌گردند؛ تست «resume rebuilds the previous reply» |
| شکست قطعی `send` وضعیت پیام را ثبت کند | ✅ | وضعیت جدید `failed`؛ اجرای بعدی بدون تأیید مدیر دوباره ارسال نمی‌کند (WAITING_FOR_USER)؛ تست «a send that fails for good» |
| `AdapterReady` و `ReplyReceived` در `task_events` | ✅ | تست «stored as task events» |
| `recover()` وقتی write/send خطا می‌دهد | ✅ | `recoverOnError`؛ خطای recover خودش خطای اصلی را نمی‌پوشاند؛ تست «failed write asks the adapter to recover» |
| اتصال تکراری در `ensureConnected` | ✅ | درخواست‌های همزمان یک `connect` مشترک دارند؛ تست «concurrent runs connect each adapter once» |
| `redactText` روی preview تأیید | ✅ | تست «approval previews are redacted» |

**ریسک باقی‌مانده برای Commit 4:** `send` پس از خطای گذرا دوباره اجرا می‌شود (تست «transient failure is retried» همین رفتار را ثبت کرده). اگر ارسال اول واقعاً انجام شده بوده باشد، پیام دوبار می‌رود. در Commit 4 پیش از تلاش دوباره باید پاسخ/متن صفحه بررسی شود که پیام واقعاً ارسال نشده باشد. تا آن زمان این ریسک در PR ثبت است.

**نتیجه تست‌ها:** `npm test` → ۳۴ تست، ۳۴ سبز، ۰ شکست.
