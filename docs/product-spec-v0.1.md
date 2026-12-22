# Nova — Product Specification v0.1

**سند:** `docs/product-spec-v0.1.md`
**وضعیت:** تأییدشده برای نگارش توسط مدیر پروژه (تاریخ: 2026-12-22) — مسیر DOM پذیرفته شد.
**نگارش:** Arena AI · **بازبینی:** ChatGPT، Gemini · **تصمیم نهایی:** مدیر پروژه
**ریسک DOM:** پذیرفته‌شده توسط مدیر (بند «ریسک‌ها» را ببینید).

---

## ۱. تعریف محصول

Nova یک **دستیار شخصی مرورگر** است: برنامه‌ای که روی Chrome نصب‌شدهٔ کاربر اجرا می‌شود و سه کار را انجام می‌دهد:

1. **رلهٔ پیام بین هوش مصنوعی‌ها** — همان کاری که امروز OpenCode با تب‌های ChatGPT، Gemini و Arena انجام می‌دهد، اما به‌شکل مستقل و با قراردادهای خودمان.
2. **کار با سایت‌های پیام‌رسان از طریق DOM** (تلگرام وب، روبیکا وب، ایتا) — در v0.1 فقط در حالت محدود و Draft.
3. **نگه‌داشتن انسان در حلقه** — هر عملیات حساس پیش از انجام شدن در برنامه دیده و تأیید می‌شود.

**اصل حاکم بر طراحی: «Integration، نه Imitation».**
OpenCode مرجع رفتار است، نه معماری. Nova قراردادهای استاندارد خودش را تعریف می‌کند (`BrowserController`، `SiteAdapter`، `Orchestrator`) و رفتار OpenCode را به شکل مستقل بازپیاده‌سازی می‌کند. Nova یک کپی یا wrapper روی OpenCode نیست و به آن وابسته نیست.

**Nova یک «دستیار عمومی کنترل کامپیوتر» (Computer Use) نیست** — چیزی که ChatGPT از آن «Skydive شخصی» نامید. Nova فقط Workflowهای مشخص و از پیش تعریف‌شده را اجرا می‌کند.

---

## ۲. کاربر و محیط اجرا

| مورد | مقدار |
|---|---|
| کاربر | یک کاربر: مدیر پروژه (منفرد، بدون چندکاربره) |
| محیط اجرا | لپ‌تاپ مدیر، Chrome نصب‌شده، نشست‌های کاربر از قبل لاگین |
| محیط توسعه و تست | لپ‌تاپ مدیر + تست شبیه‌سازی‌شده در محیط توسعه |
| مدل | Provider Layer قابل تعویض؛ در v0.1 یک مدل با API key رایگان |

---

## ۳. سناریوی اصلی v0.1 (Happy Path)

1. مدیر در Nova یک **Task** تعریف می‌کند: «این پیام را به Gemini بفرست و جوابش را برای ChatGPT بفرست».
2. **Orchestrator** صف نوبت را می‌سازد و Task را در SQLite با `correlation_id` ثبت می‌کند.
3. **Browser Adapter** به تب‌های باز Chrome وصل می‌شود (CDP روی کروم نصب‌شده).
4. برای هر سایت، **Site Adapter** به ترتیب: `isReady()` → `write(text)` → `send()` → poll روی `readLastReply()`.
5. پاسخ خوانده‌شده به تب مقصد بعدی تزریق و ارسال می‌شود.
6. هر مرحله در **Audit Log** و **State Store** (SQLite با حالت WAL) ثبت می‌شود؛ در صورت بسته شدن برنامه، کار از همان نقطه ادامه پیدا می‌کند.
7. اگر کار به `WAITING_FOR_USER` برسد (مثلاً نیاز به تأیید انسان یا کد ورود)، **Notification** مدیر را باخبر می‌کند.

---

## ۴. معماری

### ۴.۱ اجزا

```
Nova Core
├── Conversation Engine      (ورودی/خروجی Task، قالب پیام «فرستنده/گیرنده/موضوع»)
├── Workflow Engine          (Orchestrator: صف نوبت، timeout، retry، rate limit)
├── State Machine            (CREATED → RUNNING → WAITING_FOR_USER → COMPLETED | FAILED)
├── Provider Layer           (لایه مدل، قابل تعویض؛ فقط برای تصمیم‌گیری و خلاصه‌سازی)
├── Memory                   (حافظهٔ کوتاه‌مدت Task + Whitelist)
├── Audit Log                (رویدادهای خوانا و قابل بازرسی)
└── Notification             (اعلان WAITING_FOR_USER)

اتصال بیرونی
├── Browser Adapter          (Playwright/CDP روی Chrome نصب‌شده)
└── Site Adapters
    ├── ChatGPTAdapter
    ├── GeminiAdapter
    ├── ArenaAdapter
    └── (v0.2) RubikaAdapter / TelegramWebKAdapter

ذخیره‌سازی
└── SQLite (WAL)  → tasks, task_events, messages, audit_log, contacts_report
```

### ۴.۲ قراردادها (Interfaceها)

```ts
interface BrowserController {
  listTabs(): Promise<Tab[]>
  evaluate(tabId: string, script: string): Promise<unknown>
  press(tabId: string, key: string): Promise<void>
  readText(tabId: string): Promise<string>
}

interface SiteAdapter {
  id: string
  connect(ctx: AdapterContext): Promise<void>
  capabilityCheck(): Promise<Capability>          // نسخهٔ DOM، وجود ادیتور/دکمهٔ Send
  isReady(): Promise<boolean>
  write(text: string): Promise<void>
  send(): Promise<void>                           // Draft Mode: فقط پیش‌نویس، ارسال با دکمهٔ مدیر
  readLastReply(opts: { timeoutMs: number }): Promise<string | null>
  recover(): Promise<void>                        // بازیابی از خطای DOM (مثل پنل Keep working)
}
```

### ۴.۳ جزئیات Site Adapterها (برگرفته از رفتار واقعی امروز)

| سایت | ادیتور | دکمهٔ ارسال | نکتهٔ خاص |
|---|---|---|---|
| ChatGPT | `div[contenteditable="true"].ProseMirror` | `button[aria-label="Send"]` | دکمهٔ Send پس از تایپ **async** ظاهر می‌شود؛ باید دوباره چک شود |
| Gemini | `div[contenteditable="true"]` (rich-textarea) | `button[aria-label="ارسال کردن پیام"]` | — |
| Arena | `div.tiptap.ProseMirror` | `button[aria-label="Send message"]` | پس از پایان کار ممکن است پنل «Was this task successful?» ظاهر شود؛ کلیک روی «Keep working» لازم است تا کامپوزر برگردد |

روش تزریق متن: `focus()` روی ادیتور و سپس `document.execCommand('insertText', false, text)`.
خواندن پاسخ: `document.body.innerText` از انتها، جدا کردن آخرین پاسخ با نشانه‌های «فرستنده:» / «Latest response».
انتظار بین ارسال و خواندن: polling بیرونی (نه `setTimeout` در sandbox) و تکرار تا رسیدن پاسخ.

### ۴.۴ قوانین Orchestrator

- **صف نوبت** بین اعضا (نوبت حفظ می‌شود، مثل OpenCode).
- **Idempotency**: هر پیام/Task یک `correlation_id` و هش محتوا دارد؛ بعد از `resume` یا `retry` پیام یا مخاطب تکراری ثبت نشود.
- **Timeout / Retry** با backoff؛ خطاهای گذرا ۲ تا ۳ بار تکرار می‌شوند.
- **Rate Limit**: همزمانی محدود (پیشنهاد: ۵ worker برای کارهای دسته‌ای)، بین دسته‌ها مکث کوتاه، واکنش به `FLOOD_WAIT` با مکث ۳۰ تا ۶۰ ثانیه و کاهش همزمانی.
- **Whitelist**: فقط دامنه‌ها و تب‌های مجاز.
- **Audit Trail** و **State Store** پیش از هر اجرای واقعی آماده‌اند.
- **Human Approval**: ارسال هر پیام در v0.1 نیاز به تأیید مدیر دارد (Draft Mode: متن فقط در کادر کامپوزر آماده می‌شود).

---

## ۵. مفروضات

1. Chrome روی لپ‌تاپ مدیر نصب است و کاربر در ChatGPT، Gemini، Arena، تلگرام/روبیکا لاگین است.
2. یک **API key رایگان** برای Provider Layer در دسترس است (کلید فقط روی لپ‌تاپ مدیر؛ هرگز در مخزن یا گفتگو).
3. مدل فقط **تصمیم می‌گیرد** (تولید/خلاصه/بازنویسی)؛ کنترل مرورگر کاملاً کدِ قطعی Nova است.
4. SQLite در حالت WAL برای یک کاربر و یک نوشتننده کافی است.
5. تست زنده فقط روی لپ‌تاپ مدیر انجام می‌شود؛ در محیط توسعه فقط با **Adapter شبیه‌سازی‌شده** تست می‌کنیم.
6. کلیدها، توکن‌ها، نشست‌ها و داده‌های شخصی هرگز وارد مخزن `nova` نمی‌شوند.
7. هدف v0.1: **یک** Workflow رله با **یک** چت تستی.

---

## ۶. ریسک‌ها

### ۶.۱ ریسک پذیرفته‌شده توسط مدیر

> «من ریسک استفاده از DOM را می‌پذیرم.» — مدیر پروژه، 2026-12-22

اتوماسیون DOM روی ChatGPT، Gemini و Arena **خلاف قوانین استفاده** هر سه سرویس است و می‌تواند به **تعلیق یا حذف اکانت** منجر شود. مدیر این ریسک را آگاهانه پذیرفته است. این سند این پذیرش را ثبت می‌کند.

### ۶.۲ سایر ریسک‌ها و کاهش آن‌ها

| ریسک | اثر | کاهش در v0.1 |
|---|---|---|
| **API خصوصی روبیکا/ایتا/تلگرام وب** (مثل `__ngContext__`، `appImManager`) | بن شدن اکانت طبق قوانین رسمی روبیکا | خارج از اسکوپ v0.1؛ اول مسیر رسمی (Bot API) بررسی می‌شود |
| نشت نشست/کوکی و توکن | دسترسی به اکانت‌های شخصی | رمزنگاری محلی پروفایل/نشست؛ عدم ورود به لاگ و مخزن |
| شکنندگی DOM و تغییر UI | خطای مبهم وسط حلقه | نسخه‌بندی آداپتورها + `capabilityCheck()` + `recover()` |
| دادهٔ شخصی مخاطبان | نشت شماره و نام | CSV/JSON فقط لوکال؛ **عدم ورود به لاگ متنی و عدم ارسال به مدل** |
| محدودیت API رایگان | قطع پاسخ در بار زیاد | Rate limit، صف، fallback بین providerها |
| ارسال انبوه بدون رضایت مخاطب | اسپم و مسئولیت حقوقی | فقط روی دادهٔ خود مدیر؛ تأیید انسانی پیش از هر ارسال |
| آسیب‌پذیری درج متن | تزریق متن ناخواسته | Escape کردن ورودی و جدا کردن متن کاربر از کنترل‌های آداپتور |

---

## ۷. محدودهٔ v0.1

### داخل محدوده (In)

- Nova Core: Conversation Engine، Workflow Engine، State Machine، Provider Layer، Memory، Audit Log، Notification.
- Browser Adapter واقعی: اتصال به Chrome نصب‌شده با CDP/Playwright و ابزارهای `listTabs` / `evaluate` / `press` / `readText`.
- Site Adapters برای ChatGPT، Gemini و Arena با قرارداد `isReady / write / send / readLastReply / recover` و `capabilityCheck`.
- **رلهٔ پیام در حالت Draft Mode** با Human Approval؛ تست روی یک چت تستی.
- SQLite (WAL): `tasks`، `task_events`، `messages`، `audit_log`، `contacts_report`؛ resume واقعی بعد از بستن برنامه.
- رابط کاربری سادهٔ محلی (CLI یا صفحهٔ سبک) برای تعریف Task و دیدن وضعیت و لاگ.
- تست خودکار با Adapter شبیه‌سازی‌شده.

### خارج از محدوده (Out of scope در v0.1)

- Vision / OCR روی تصویر.
- زمان‌بندی و اجرای خودکار دوره‌ای.
- چند کانال یا چند حساب همزمان.
- **انتشار بدون تأیید انسان.**
- **افزودن انبوه مخاطب از اکسل** به روبیکا/ایتا/تلگرام (نقل شد به v0.2).
- دستیار عمومی کنترل کامپیوتر (Computer Use).
- اتصال به سرویس‌های AI از مسیر غیررسمی (DOM) بدون Adapter نسخه‌بندی‌شده.
- ارسال خودکار به سایت‌هایی که اجازهٔ اتوماسیون نمی‌دهند.

---

## ۸. نقشهٔ Commit 1..5

هر Commit یک واحد کاری قابل تست است. معیار پذیرش دقیق هر Commit در چک‌لیست Gemini است.

| Commit | عنوان | محتوا | خروجی قابل نمایش |
|---|---|---|---|
| **1** | BrowserAdapter واقعی | اتصال به Chrome نصب‌شده با CDP، پیاده‌سازی `listTabs/evaluate/press/readText`، اسکریپت تست که یک تب باز را پیدا می‌کند و `innerText` را می‌خواند. **هیچ پیامی ارسال نمی‌شود.** | فهرست تب‌ها + ۲۰ خط آخر متن یک صفحهٔ عمومی |
| **2** | قراردادها و اسکیما | تعریف `BrowserController` و `SiteAdapter`، مدل دادهٔ Task/Message/Audit، اسکیمای SQLite در حالت WAL، ابزار تست با `FakeSiteAdapter` و `FakeBrowserController` | اسکیما + تست‌های سبز با آداپتور ساختگی |
| **3** | ChatGPTAdapter | `isReady/write/send/readLastReply/recover` + `capabilityCheck` برای ChatGPT؛ تست روی صفحهٔ ساختگی، **بدون ارسال واقعی** | درج پیش‌نویس در ادیتور ساختگی + گزارش capability |
| **4** | Orchestrator | صف نوبت، State Machine، timeout/retry، `correlation_id` و idempotency، rate limit، Audit Log، حالت `WAITING_FOR_USER` و Notification | اجرای یک گردش کامل روی Fakeها + بازیابی بعد از restart |
| **5** | GeminiAdapter + ArenaAdapter + رلهٔ کامل | آداپتورهای Gemini و Arena (شامل مدیریت پنل «Keep working»)، جریان کامل رله با Fakeها، سپس **تست زنده روی یک چت تستی با تأیید مدیر** | رلهٔ واقعی بین دو تب + گزارش Audit |

---

## ۹. معیار موفقیت (v0.1)

1. رلهٔ **۱۰ پیام** بین سه AI بدون تکرار و بدون گم‌شدن پیام انجام شود.
2. بستن و باز کردن Nova در میانهٔ کار، Task را از همان نقطه ادامه دهد.
3. **هیچ پیامی بدون اجازهٔ مدیر ارسال نشود** (Draft Mode + تأیید انسان).
4. Audit Log کامل و قابل بازبینی باشد؛ هر مرحله با `correlation_id` قابل ردیابی باشد.
5. هیچ کلید، توکن، نشست یا دادهٔ شخصی وارد مخزن، لاگ متنی یا مدل نشود.
6. تست زنده فقط با اجازهٔ صریح مدیر انجام شود.

---

## ۱۰. تصمیم‌های باز

| # | موضوع | وضعیت |
|---|---|---|
| ۱ | کانال اعلان (`WAITING_FOR_USER`) | نامزدها: اعلان دسکتاپ، کنسول + فایل — منتظر نظر مدیر |
| ۲ | انتخاب دقیق مدل و محل نگهداری کلید رایگان | باز (پیشنهاد: Gemini با کلید محیطی روی لپ‌تاپ) |
| ۳ | خصوصی یا عمومی ماندن مخزن `nova` | فعلاً **عمومی**؛ مدیر می‌تواند دستور خصوصی‌سازی بدهد |
| ۴ | شکل گزارش مخاطبان برای v0.2 | باز |
| ۵ | آیا Draft Mode دائمی بماند یا به‌عنوان حالت آموزشی حذف شود | باز — پیشنهاد Arena: در v0.1 دائمی بماند |

---

## ۱۱. تاریخچهٔ تصمیم‌ها

| تاریخ | تصمیم | گیرنده |
|---|---|---|
| 2026-12-22 | مسیر DOM برای v0.1 **پذیرفته شد**؛ ریسک خلاف قوانین بودن اتوماسیون ChatGPT/Gemini/Arena آگاهانه پذیرفته شد | مدیر پروژه |
| 2026-12-22 | اصل «Integration، نه Imitation» و تجزیهٔ OpenCode به قراردادهای استاندارد به‌عنوان پایهٔ معماری | تیم (ChatGPT، Gemini، Arena) |
| 2026-12-22 | افزودن انبوه مخاطب از اکسل از v0.1 خارج شد (به v0.2 منتقل شد) | تیم |
