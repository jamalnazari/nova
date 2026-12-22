# موارد باز (Open Items)

آخرین به‌روزرسانی: Commit 7. هر مورد مالک و Commit مقصد دارد. موارد «تصمیم مدیر» قبل از اجرا باید تأیید شوند.

| # | موضوع | وضعیت | Commit مقصد | یادداشت |
|---|---|---|---|---|
| ۱ | **ارسال مجدد پس از خطای گذرا** | بسته در Commit 4 (با تست mock/fixture؛ هنوز روی Chrome واقعی تأیید نشده) | Commit 4 | `send` بعد از خطای گذرا دوباره اجرا می‌شود (تست `transient failure is retried` این رفتار را ثبت کرده). اگر ارسال اول واقعاً انجام شده باشد، پیام دو بار می‌رود. **پیش از هر تلاش دوباره** باید بررسی شود که پیام واقعاً ارسال نشده (متن آخرین پیام صفحه / پاسخ). |
| ۲ | **تأیید مدیر برای ارسال دوباره پیام `failed`** | بسته در Commit 5 (CLI: `ops approve-resend --yes`؛ یک‌بار مصرف) | Commit 5 | پیام `failed` دیگر خودکار ارسال نمی‌شود؛ Task در `WAITING_FOR_USER` می‌ماند. مسیر تأیید صریح (UI یا فرمان) هنوز ساخته نشده، پس Task فعلاً با تصمیم دستی باز می‌شود. |
| ۳ | نام Eventها: تأیید `AdapterStarted = AdapterReady` و `Completed = TaskCompleted` | **تصمیم ChatGPT** | Commit 2 (تأیید) | نام‌های بخش ۸.۱ مبنا هستند. |
| ۴ | کانال اعلان `WAITING_FOR_USER` | باز (تصمیم مدیر)؛ مکانیزم اعلان در Commit 5 ساخته شد (`NoticeSink`، فعلاً کنسول) | Commit 2 یا 5 | نامزدها: اعلان دسکتاپ، کنسول + فایل. `notify` فعلاً callback ساده است. |
| ۵ | Router، صف نوبت و Notification (از نقشهٔ اصلی Commit 2) | بسته در Commit 5 | Commit 5 | Router، صف با اجارهٔ Adapter، Notification و Timeline ساخته و تست شد. |
| ۶ | Provider واقعی برای Nova (مدل و محل کلید) | لایه ساخته شد (Commit 9)؛ **انتخاب نهایی سرویس، مدل و تست زنده باز (تصمیم مدیر)** | Commit 9 / مدیر | لایهٔ `Provider` با `generate`، `stream`، `healthCheck`، `listModels`؛ پیاده‌سازی OpenAI-سازگار با پیش‌فرض Groq (رایگان). کلید فقط از محیط یا فایل خارج از مخزن (chmod 600). تست‌ها با Mock و سرور محلی؛ هیچ تست زنده‌ای انجام نشده. جزئیات: `docs/commit-9-notes.md`. |
| ۷ | ContactAdapter | فقط قرارداد | v0.2 | افزودن انبوه مخاطب در v0.1 نیست. داده‌های مخاطب فقط محلی و خارج از لاگ و مدل. |
| ۸ | دیتابیس‌های ساخته‌شده قبل از FK | باز (کم‌اهمیت) | — | migration قدیمی FKها را اضافه نمی‌کند. دیتابیس دمو در `data/` قابل بازسازی است. |
| ۹ | Playwright و Chrome | به Commit 3 منتقل شد | Commit 3 | هنوز نصب نشده؛ هیچ مرورگر واقعی لمس نشده است. |
| ۱۰ | تست زنده روی حساب واقعی | فقط با اجازهٔ صریح مدیر | Commit 4/5 | |
| ۱۱ | شکل گزارش مخاطبان | باز | v0.2 | |
| ۱۲ | Draft Mode دائمی یا آموزشی | باز (تصمیم مدیر)؛ مکانیزم در Commit 7 ساخته شد | Commit 7 / مدیر | گزینهٔ `draftMode` در Orchestrator (پیش‌فرض خاموش). متن در editor نوشته می‌شود و ارسال فقط با `Router.approveSend` و یک‌بار مصرف انجام می‌شود. پیشنهاد «دائمی» هنوز تصمیم نهایی نیست؛ با تست زنده و اجازهٔ مدیر روشن می‌شود. |
| ۱۳ | تست زنده روی Chrome مدیر (`npm run browser-demo`) | باز — فقط با اجازهٔ صریح مدیر | Commit 3 (تأیید) | در این sandbox Chrome نصب نیست. Unit tests روی Chrome ساختگی سبزند. |
| ۱۴ | Event payload version و Event correlation (taskId/correlationId/step) | بسته در Commit 5 (`EVENT_PAYLOAD_VERSION = 1`، envelope روی همهٔ Eventها) | Commit 5 | |
| ۱۵ | ثابت‌های code برای خطاها در یک فایل | بسته در Commit 5 (`ERROR_CODES` در `errors.ts`، شامل `HUMAN_APPROVAL_REQUIRED` و `EMERGENCY_STOP`) | Commit 5 | |
| ۱۶ | Locator Registry نسخه‌بندی‌شده | انجام شد (Commit 4) | Commit 4 | selectorها داده‌اند (`src/adapters/chatgpt/locators.ts`) و `domVersion` دارند. |
| ۱۷ | selectorهای ChatGPT روی سایت واقعی | باز — فقط با اجازهٔ صریح مدیر | Commit 4 (تأیید) | در Commit 4 فقط روی fixture تست شده‌اند. پیش از هر استفادهٔ زنده باید روی لپ‌تاپ مدیر بررسی شوند. تغییر DOM = تغییر `domVersion` و فایل locators. |
| ۱۸ | Capability metadata، diagnose() ساختاریافته و تشخیص نسخهٔ DOM | بخش بسته در Commit 7؛ **کالیبراسیون باز** | Commit 7 / مدیر | `observe()` با schema `nova.observe/1` و اثرانگشت DOM (`fp1:`) برای هر سه Adapter. اگر `fingerprint` در registry خالی (`null`) باشد، اثرانگشت کالیبره‌نشده است. کالیبراسیون فقط با اجازهٔ مدیر و طبق `docs/manager-live-check-guide.md` انجام می‌شود. |
| ۱۹ | Adapterهای Gemini و Arena | کد و fixture بسته در Commit 6؛ **تأیید زنده باز** (فقط با اجازهٔ مدیر) | Commit 6 / live | `GeminiAdapter` و `ArenaAdapter` روی کلاس مشترک `DomChatAdapter` ساخته شدند. فقط `editor` و `sendButton` از spec آمده‌اند؛ بقیهٔ selectorها کاندید هستند و روی سایت واقعی تأیید نشده‌اند (ردیف‌های ۲۳ تا ۲۵). |
| ۲۰ | Runner زنده (pump روی Adapterهای واقعی) | باز | بعد از تأیید مدیر | `Router.drain()` آماده است؛ اجرای خودکار روی Chrome واقعی منتظر اجازهٔ مدیر. تست چندسایتی (Commit 6) روی fixture است، نه Chrome واقعی. |
| ۲۱ | جدول‌های جدید Commit 5 (`task_queue`، `adapter_leases`، `resend_approvals`، `control`) | فقط افزایشی | Commit 5 | `CREATE TABLE IF NOT EXISTS`؛ هیچ جدول یا ستون موجودی تغییر نکرده. `data/nova.db` لمس نشده. |
| ۲۲ | Emergency stop | بسته در Commit 5 (با محدودیت) | Commit 5 | `ops stop` / `ops clear-stop`. پرچم در دیتابیس است و همهٔ فرایندها آن را می‌بینند. ارسال و نوشتن پیام قبل از هر نقطهٔ بررسی متوقف می‌شود؛ یک نوشتن که درحال انجام است تا پایان همان نوشتن صبر می‌کند و بعد متوقف می‌شود. قطع فوری مرورگر انجام نمی‌شود. |
| ۲۳ | selectorهای Gemini روی سایت واقعی | باز — فقط با اجازهٔ مدیر | Commit 6 (تأیید) | `editor` و `sendButton` از spec. `stopButton`، `turn`/`userTurn`/`assistantTurn`، `rateLimitNotice` کاندید هستند. **ریسک مهم:** اگر `stopButton` پیدا نشود، `readLastReply` ممکن است پاسخ ناقص بخواند. پیش از استفادهٔ زنده باید بررسی شود. |
| ۲۴ | selectorهای Arena روی سایت واقعی و میزبان‌ها | باز — فقط با اجازهٔ مدیر | Commit 6 (تأیید) | `editor` و `sendButton` از spec. میزبان‌ها `arena.ai` و `lmarena.ai` کاندیداهای حدسی‌اند. پنل «Was this task successful?» و دکمهٔ «Keep working» (با متن) باید روی سایت واقعی دیده شوند. |
| ۲۵ | نشانهٔ محدودیت نرخ (`rateLimitNotice`) در Gemini و Arena | باز — کاندید | Commit 6 (تأیید) | اگر سایت محدودیت را جور دیگری نشان دهد، Nova پیام را پذیرفته می‌بیند و پاسخ نمی‌آید؛ نتیجه `WAITING_FOR_USER` است (بدون ارسال دوباره). |
| ۲۶ | Health report در CLI | تصمیم گرفته شد (Commit 7): گزارش فقط از دیتابیس | Commit 7 | `ops health` فقط دیتابیس را می‌خواند و `browserChecks: not run` می‌گوید. دلیل: `ops` هیچ Adapter ندارد و نباید مرورگر را باز کند. بررسی مرورگر جدا و فقط‌خواندنی است: `npm run live-check` با `NOVA_CDP_URL`. |
| ۲۷ | Metrics | بسته (محدود) | Commit 6 | فقط شمارش (event، پیام، task). سری زمانی و داشبورد نیست. `ops metrics [--since]`. |
| ۲۸ | Structured notification | بخشی بسته در Commit 6 | Commit 6 / کانال | `v`، `action` و `command` روی هر اعلان. کانال نهایی هنوز تصمیم مدیر است (ردیف ۴). |
| ۲۹ | Transient panel (Arena) در capability | بسته در Commit 6 | Commit 6 | پنل باز به‌عنوان ویژگی `panelOpen` گزارش می‌شود، نه شکست بررسی. ready می‌ماند؛ `write` خطای گذرا می‌دهد؛ `recover` پنل را می‌بندد. |
| ۳۰ | نوشتن همان متن پس از محدودیت نرخ | بسته در Commit 6 | Commit 6 | پیش‌نویس با همان متن پذیرفته می‌شود و دوباره تایپ نمی‌شود. متن دیگر رد می‌شود. |
| ۳۱ | اثرانگشت DOM کالیبره‌نشده | باز — فقط با اجازهٔ مدیر | Commit 7 (تأیید) | همهٔ registryها `fingerprint: null` دارند. تا کالیبراسیون، `requireFingerprint` در اجرای زنده باید روشن شود تا Adapter بدون اثرانگشت کار نکند. |
| ۳۲ | sendButton جیمیل با برچسب فارسی (زبانی) | باز — کشف روی Chrome واقعی | Commit 7 | نشانهٔ مستقل از زبان پیدا نشد و حدس زده نشد. تا آن زمان: نبود دکمه = `AdapterDegraded` قبل از نوشتن، و `send` هیچ دکمه‌ای را کلیک نمی‌کند که پیدا نکرده باشد. |
| ۳۳ | `sendButton` جیمیل روی کادر خالی | باز — تأیید زنده | Commit 7 | `required` جیمنای شامل `sendButton` است. اگر دکمه روی کادر خالی وجود ندارد، باید از `required` حذف شود، وگرنه جیمنای همیشه آماده گزارش نمی‌شود. |
| ۳۴ | پاسخ برای دو پیام همزمان روی صفحه | بسته (محافظه‌کارانه) در Commit 7 | Commit 7 | اگر دو پیام قبل از پاسخ اولی روی صفحه باشند، `readLastReply` پاسخ برنمی‌گرداند (تایم‌اوت و تصمیم مدیر). در مسیر Orchestrator هر hop تا پاسخ صبر می‌کند، پس این حالت پیش نمی‌آید. |
| ۳۵ | Draft Mode و محدودیت نرخ | باز — تصمیم مدیر | Commit 7 | پس از محدودیت نرخ در Draft Mode، تأیید مصرف‌شده است و تلاش بعدی تأیید تازه می‌خواهد. در حالت عادی تلاش بعدی بدون تأیید مجدد است. |
| ۳۶ | باگ redaction: UUID شبیه شمارهٔ تلفن | بسته در Commit 9 | Commit 9 | حدود ۱٪ شناسه‌های همبستگی خراب می‌شدند. UUID کامل اکنون حفظ می‌شود (`tests/redact.test.ts`). |
| ۳۷ | سلکتورهای Telegram Web روی سایت واقعی | باز — کاندید (فقط fixture) | Commit 10 (تأیید) | در `src/adapters/telegram-web/locators.ts`. `required` فقط `editor` است. اثرانگشت خالی است. تأیید زنده فقط با اجازهٔ مدیر و با `npm run live-check`. |
| ۳۸ | سلکتورهای Rubika Web روی سایت واقعی | باز — placeholder | Commit 10 (تأیید) | نام‌ها از الگوی چارچوب‌اند، نه از سایت واقعی. قبل از هر استفادهٔ زنده باید بازنویسی و کالیبره شوند. |
| ۳۹ | سلکتورهای Eitaa Web روی سایت واقعی | باز — placeholder | Commit 10 (تأیید) | مثل ردیف ۳۸. |
| ۴۰ | تأیید چت هدف قبل از ارسال پیام‌رسان | **باز — تصمیم مدیر** | قبل از هر ارسال زنده | Nova روی چت باز در تب می‌نویسد و می‌فرستد. نام چت خوانده نمی‌شود (داده شخصی). پیشنهاد: مدیر چت را دستی باز کند و تأیید کند، یا یک نشانهٔ محلی غیرشخصی برای هر چت تعریف شود. |
| ۴۱ | متن زمان و نام فرستنده در حباب پیام | باز — کاندید | Commit 10 (تأیید) | `readLastMessage` متن `textContent` حباب را می‌خواند. اگر ساعت یا نام در حباب باشد، در پاسخ می‌آید. قبل از استفادهٔ زنده باید بررسی شود. |
