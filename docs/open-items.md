# موارد باز (Open Items)

آخرین به‌روزرسانی: Commit 5. هر مورد مالک و Commit مقصد دارد. موارد «تصمیم مدیر» قبل از اجرا باید تأیید شوند.

| # | موضوع | وضعیت | Commit مقصد | یادداشت |
|---|---|---|---|---|
| ۱ | **ارسال مجدد پس از خطای گذرا** | بسته در Commit 4 (با تست mock/fixture؛ هنوز روی Chrome واقعی تأیید نشده) | Commit 4 | `send` بعد از خطای گذرا دوباره اجرا می‌شود (تست `transient failure is retried` این رفتار را ثبت کرده). اگر ارسال اول واقعاً انجام شده باشد، پیام دو بار می‌رود. **پیش از هر تلاش دوباره** باید بررسی شود که پیام واقعاً ارسال نشده (متن آخرین پیام صفحه / پاسخ). |
| ۲ | **تأیید مدیر برای ارسال دوباره پیام `failed`** | بسته در Commit 5 (CLI: `ops approve-resend --yes`؛ یک‌بار مصرف) | Commit 5 | پیام `failed` دیگر خودکار ارسال نمی‌شود؛ Task در `WAITING_FOR_USER` می‌ماند. مسیر تأیید صریح (UI یا فرمان) هنوز ساخته نشده، پس Task فعلاً با تصمیم دستی باز می‌شود. |
| ۳ | نام Eventها: تأیید `AdapterStarted = AdapterReady` و `Completed = TaskCompleted` | **تصمیم ChatGPT** | Commit 2 (تأیید) | نام‌های بخش ۸.۱ مبنا هستند. |
| ۴ | کانال اعلان `WAITING_FOR_USER` | باز (تصمیم مدیر)؛ مکانیزم اعلان در Commit 5 ساخته شد (`NoticeSink`، فعلاً کنسول) | Commit 2 یا 5 | نامزدها: اعلان دسکتاپ، کنسول + فایل. `notify` فعلاً callback ساده است. |
| ۵ | Router، صف نوبت و Notification (از نقشهٔ اصلی Commit 2) | بسته در Commit 5 | Commit 5 | Router، صف با اجارهٔ Adapter، Notification و Timeline ساخته و تست شد. |
| ۶ | Provider واقعی برای Nova (مدل و محل کلید) | باز (تصمیم مدیر) | قبل از Commit 5 | فقط قرارداد و Mock وجود دارد. کلید هرگز در مخزن نیست. |
| ۷ | ContactAdapter | فقط قرارداد | v0.2 | افزودن انبوه مخاطب در v0.1 نیست. داده‌های مخاطب فقط محلی و خارج از لاگ و مدل. |
| ۸ | دیتابیس‌های ساخته‌شده قبل از FK | باز (کم‌اهمیت) | — | migration قدیمی FKها را اضافه نمی‌کند. دیتابیس دمو در `data/` قابل بازسازی است. |
| ۹ | Playwright و Chrome | به Commit 3 منتقل شد | Commit 3 | هنوز نصب نشده؛ هیچ مرورگر واقعی لمس نشده است. |
| ۱۰ | تست زنده روی حساب واقعی | فقط با اجازهٔ صریح مدیر | Commit 4/5 | |
| ۱۱ | شکل گزارش مخاطبان | باز | v0.2 | |
| ۱۲ | Draft Mode دائمی یا آموزشی | باز (پیشنهاد: دائمی) | Commit 5 | |
| ۱۳ | تست زنده روی Chrome مدیر (`npm run browser-demo`) | باز — فقط با اجازهٔ صریح مدیر | Commit 3 (تأیید) | در این sandbox Chrome نصب نیست. Unit tests روی Chrome ساختگی سبزند. |
| ۱۴ | Event payload version و Event correlation (taskId/correlationId/step) | بسته در Commit 5 (`EVENT_PAYLOAD_VERSION = 1`، envelope روی همهٔ Eventها) | Commit 5 | |
| ۱۵ | ثابت‌های code برای خطاها در یک فایل | بسته در Commit 5 (`ERROR_CODES` در `errors.ts`، شامل `HUMAN_APPROVAL_REQUIRED` و `EMERGENCY_STOP`) | Commit 5 | |
| ۱۶ | Locator Registry نسخه‌بندی‌شده | انجام شد (Commit 4) | Commit 4 | selectorها داده‌اند (`src/adapters/chatgpt/locators.ts`) و `domVersion` دارند. |
| ۱۷ | selectorهای ChatGPT روی سایت واقعی | باز — فقط با اجازهٔ صریح مدیر | Commit 4 (تأیید) | در Commit 4 فقط روی fixture تست شده‌اند. پیش از هر استفادهٔ زنده باید روی لپ‌تاپ مدیر بررسی شوند. تغییر DOM = تغییر `domVersion` و فایل locators. |
| ۱۸ | Capability metadata، diagnose() ساختاریافته و تشخیص نسخهٔ DOM | بخشی بسته در Commit 5 | Commit 5 / بعد | `Capability.metadata` (locatorهای `required` گمشده) و `diagnose()` با schema `nova.diagnose/1` (فقط ChatGPT) بسته شدند. تشخیص نسخهٔ DOM با اثرانگشت هنوز نیست؛ فعلاً فقط بررسی locatorهای `required`. |
| ۱۹ | Adapterهای Gemini و Arena | کد و fixture بسته در Commit 6؛ **تأیید زنده باز** (فقط با اجازهٔ مدیر) | Commit 6 / live | `GeminiAdapter` و `ArenaAdapter` روی کلاس مشترک `DomChatAdapter` ساخته شدند. فقط `editor` و `sendButton` از spec آمده‌اند؛ بقیهٔ selectorها کاندید هستند و روی سایت واقعی تأیید نشده‌اند (ردیف‌های ۲۳ تا ۲۵). |
| ۲۰ | Runner زنده (pump روی Adapterهای واقعی) | باز | بعد از تأیید مدیر | `Router.drain()` آماده است؛ اجرای خودکار روی Chrome واقعی منتظر اجازهٔ مدیر. تست چندسایتی (Commit 6) روی fixture است، نه Chrome واقعی. |
| ۲۱ | جدول‌های جدید Commit 5 (`task_queue`، `adapter_leases`، `resend_approvals`، `control`) | فقط افزایشی | Commit 5 | `CREATE TABLE IF NOT EXISTS`؛ هیچ جدول یا ستون موجودی تغییر نکرده. `data/nova.db` لمس نشده. |
| ۲۲ | Emergency stop | بسته در Commit 5 (با محدودیت) | Commit 5 | `ops stop` / `ops clear-stop`. پرچم در دیتابیس است و همهٔ فرایندها آن را می‌بینند. ارسال و نوشتن پیام قبل از هر نقطهٔ بررسی متوقف می‌شود؛ یک نوشتن که درحال انجام است تا پایان همان نوشتن صبر می‌کند و بعد متوقف می‌شود. قطع فوری مرورگر انجام نمی‌شود. |
| ۲۳ | selectorهای Gemini روی سایت واقعی | باز — فقط با اجازهٔ مدیر | Commit 6 (تأیید) | `editor` و `sendButton` از spec. `stopButton`، `turn`/`userTurn`/`assistantTurn`، `rateLimitNotice` کاندید هستند. **ریسک مهم:** اگر `stopButton` پیدا نشود، `readLastReply` ممکن است پاسخ ناقص بخواند. پیش از استفادهٔ زنده باید بررسی شود. |
| ۲۴ | selectorهای Arena روی سایت واقعی و میزبان‌ها | باز — فقط با اجازهٔ مدیر | Commit 6 (تأیید) | `editor` و `sendButton` از spec. میزبان‌ها `arena.ai` و `lmarena.ai` کاندیداهای حدسی‌اند. پنل «Was this task successful?» و دکمهٔ «Keep working» (با متن) باید روی سایت واقعی دیده شوند. |
| ۲۵ | نشانهٔ محدودیت نرخ (`rateLimitNotice`) در Gemini و Arena | باز — کاندید | Commit 6 (تأیید) | اگر سایت محدودیت را جور دیگری نشان دهد، Nova پیام را پذیرفته می‌بیند و پاسخ نمی‌آید؛ نتیجه `WAITING_FOR_USER` است (بدون ارسال دوباره). |
| ۲۶ | Health report در CLI | محدود | Commit 6 / بعد | `buildHealthReport` فقط در فرایندی کار می‌کند که Adapterها را دارد. `ops` فهرست Adapter ندارد، پس گزارش سلامت سایت‌ها را نمی‌بیند. |
| ۲۷ | Metrics | بسته (محدود) | Commit 6 | فقط شمارش (event، پیام، task). سری زمانی و داشبورد نیست. `ops metrics [--since]`. |
| ۲۸ | Structured notification | بخشی بسته در Commit 6 | Commit 6 / کانال | `v`، `action` و `command` روی هر اعلان. کانال نهایی هنوز تصمیم مدیر است (ردیف ۴). |
| ۲۹ | Transient panel (Arena) در capability | بسته در Commit 6 | Commit 6 | پنل باز به‌عنوان ویژگی `panelOpen` گزارش می‌شود، نه شکست بررسی. ready می‌ماند؛ `write` خطای گذرا می‌دهد؛ `recover` پنل را می‌بندد. |
| ۳۰ | نوشتن همان متن پس از محدودیت نرخ | بسته در Commit 6 | Commit 6 | پیش‌نویس با همان متن پذیرفته می‌شود و دوباره تایپ نمی‌شود. متن دیگر رد می‌شود. |

