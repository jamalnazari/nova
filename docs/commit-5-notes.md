# Commit 5 — Router، Queue، Notification، Timeline، Replay، E2E

**وضعیت:** کد و تست‌ها کامل (144/144). هیچ تست زنده‌ای انجام نشده؛ مدیر در استراحت است و فقط Mock و fixture استفاده شد.

## ۱. Queue و Router
- `src/core/queue.ts`: نوبت FIFO بر اساس `seq`. هر Task قبل از اجرا همهٔ Adapterهای مسیرش را اجاره می‌کند. Taskهای منتظر (parked یا با تأخیر) نوبت خود را نگه می‌دارند و Adapterهایشان را می‌بندند؛ Task بعدی روی همان سایت جلو نمی‌افتد.
- اجاره با زمان انقضا دارد. اگر فرایند بمیرد، `recoverExpired` پس از انقضا Task را به صف برمی‌گرداند.
- `src/core/router.ts`: `submit` (اعتبارسنجی مسیر: Adapter ناشناخته و بدنهٔ خالی رد می‌شود)، `pumpOnce` / `drain`، `resume`، `retry`، `approveResend`.

## ۲. توقف‌ها و اعلان
- سه نوع توقف: `WAITING_FOR_USER`، `RATE_LIMITED` (با زمان retry در صف)، `HUMAN_APPROVAL_REQUIRED`.
- `src/core/notifier.ts`: هر اعلان اول در دیتابیس ثبت می‌شود، بعد به `NoticeSink` می‌رود. یک توقف باز فقط یک‌بار اعلام می‌شود؛ `resume` آن را می‌بندد.

## ۳. Replay ایمن
- Resume از آخرین نقطهٔ معتبر: پیامی که `received` است رد می‌شود (`MessageSkipped`)؛ پیامی که `sent` است فقط پاسخش خوانده می‌شود، هرگز دوباره ارسال نمی‌شود.
- پیش‌نویس (`draft`) فقط بعد از تأیید ساخته می‌شود، پس دوباره‌نوشتن آن بدون پرسش دوباره انجام می‌شود.
- ارسال با `RateLimited` پیام را `draft` نگه می‌دارد (سایت پذیرفته نکرده)؛ ارسال با خطای دیگر `failed` می‌شود و تأیید صریح لازم دارد.
- خطای گذرا بعد از ارسال در خواندن پاسخ، توقف `WAITING_FOR_USER` است، نه شکست Task.
- ChatGPT: نوشتن همان متنِ موجود در ادیتور دوباره انجام نمی‌شود (idempotent).

## ۴. تأیید ارسال دوباره (ساده)
- `ops approve-resend <messageId> --yes`: فقط برای پیام `failed`، یک‌بار مصرف. قبل از آن صفحهٔ چت را خودتان بررسی کنید، چون ممکن است ارسال اول واقعاً انجام شده باشد.

## ۵. Event، خطا، Timeline، Diagnose
- هر Event: `v = 1`، `taskId`، `correlationId`، `step`. (`EVENT_PAYLOAD_VERSION`)
- `ERROR_CODES` ثابت برای همهٔ خطاها.
- `buildTimeline` / `formatTimeline`: همهٔ Eventهای یک Task به ترتیب، بدون متن پیام.
- `Capability.metadata`: locator های `required` گم‌شده (تشخیص تغییر DOM).
- `diagnose()` ChatGPT با schema `nova.diagnose/1`: فلگ و شمارش، بدون متن.

## ۶. تغییرات پایگاه داده
- فقط جدول‌های جدید با `CREATE TABLE IF NOT EXISTS`: `task_queue`، `adapter_leases`، `resend_approvals`. هیچ جدول یا ستون موجودی تغییر نکرد. دیتابیس `data/nova.db` در این Commit لمس نشد.

## ۷. توقف اضطراری
- `ops stop` (یا `Router.emergencyStop`): پرچم در جدول `control` ذخیره می‌شود، پس همهٔ فرایندها آن را می‌بینند. Taskهای در صف یا منتظر، بدون زمان retry parked می‌شوند. Taskهای تمام‌شده تغییر نمی‌کنند.
- Orchestrator قبل از هر hop، بعد از تأیید و قبل از نوشتن، و بعد از نوشتن و قبل از ارسال بررسی می‌کند. پیامی که فقط نوشته شده (`draft`) ارسال نمی‌شود؛ resume همان متن را دوباره می‌نویسد (idempotent) و بعد می‌فرستد.
- `ops clear-stop` پرچم را برمی‌دارد؛ Taskها همچنان با `resume` باید ادامه یابند.
- وضعیت دقیق هر Task با `ops task <id>` یا `Router.taskStatus()` (state، صف، توقف آخر، پیام‌ها با status)، حتی در حالت توقف.
- محدودیت: قطع فوری مرورگر نیست. یک نوشتن که در حال انجام است تا پایان همان نوشتن صبر می‌کند.

## ۸. ops و Adapterها
- `KNOWN_ADAPTER_IDS = ['chatgpt']`. Router فقط Routeهایی را می‌پذیرد که Adapterشان شناخته‌شده است.
- CLI هیچ Adapterای ندارد و تأیید را همیشه رد می‌کند؛ پس نمی‌فرستد. `resume` فقط صف می‌کند؛ فرایندی که Adapter دارد آن را اجرا می‌کند.
- اگر Adapter در فرایند اجرا ثبت نباشد، Task به `WAITING_FOR_USER` می‌رود (نه `FAILED`).

## ۹. آنچه هنوز نیست
- Adapterهای Gemini و Arena: تصمیم scope با OpenCode/ChatGPT مانده است.
- Runner زنده روی Chrome واقعی و تست زنده (منتظر اجازهٔ مدیر).
- تشخیص نسخهٔ DOM با اثرانگشت (فعلاً فقط locatorهای `required`).
- کانال اعلان نهایی (دسکتاپ یا فایل): فعلاً کنسول و ذخیرهٔ دیتابیس (open item ۴).
- Locatorهای ChatGPT روی سایت واقعی تأیید نشده‌اند (open item ۱۷).
