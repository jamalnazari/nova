# Commit 10 — چارچوب Adapterهای پیام‌رسان

**هدف:** سه Adapter پیام‌رسان وب (TelegramWeb، RubikaWeb، EitaaWeb) روی یک چارچوب مشترک. نه اتوماسیون کامل. پیشنهاد ChatGPT مبنا بود؛ مدیر در استراحت است.

**وضعیت:** کد و تست کامل. فقط Fixture (jsdom) و Mock. **هیچ تست زنده‌ای روی حساب واقعی انجام نشده است.** سلکتورهای سه پیام‌رسان **کاندید یا placeholder** هستند و روی سایت واقعی تأیید نشده‌اند (ردیف‌های ۳۷ تا ۴۱ در `open-items.md`).

## ۱. معیار موفقیت: Core بدون تغییر

- `git diff main -- src/core` خالی است.
- تست `adding the three messengers needed no Core change` تأیید می‌کند که هیچ فایل Core نام این سه Adapter را ندارد.
- Router شناسهٔ Adapter را از فهرست `KNOWN_ADAPTER_IDS` (در `src/adapters/`) می‌گیرد؛ شناسهٔ ناشناخته رد می‌شود (تست `the router accepts the messenger ids...`).

## ۲. آنچه ساخته شد

| فایل | کار |
|---|---|
| `src/adapters/common/messenger-adapter.ts` | چارچوب مشترک پیام‌رسان‌ها: `writeDraft` و `readLastMessage` |
| `src/adapters/telegram-web/` | `TelegramWebAdapter` و registry (کاندید) |
| `src/adapters/rubika-web/` | `RubikaWebAdapter` و registry (placeholder) |
| `src/adapters/eitaa-web/` | `EitaaWebAdapter` و registry (placeholder) |
| `src/adapters/common/dom-chat-adapter.ts` | صفحهٔ ورود (`signedOut`) و یک ترتیب بررسی؛ دو متد `protected` |
| `src/adapters/known-adapters.ts` | سه شناسهٔ جدید |
| `src/browser/live-check.ts` | سه Adapter و hostهایشان برای `npm run live-check` (فقط‌خواندنی) |
| `tests/fixtures/fake-sites.ts` | سه سایت جدید در fixture، و صفحهٔ ورود |
| `tests/messengers.test.ts` | ۴۱ تست: هر سه Adapter با یک مجموعه تست |
| `tests/multisite-messengers.test.ts` | ۴ تست: گردش چندسایتی با شش Adapter، یک بازراه‌اندازی و یک ورود |

## ۳. قابلیت‌های پایه (هر سه Adapter)

| قابلیت | کجا | یادداشت |
|---|---|---|
| `capabilityCheck()` | از چارچوب پایه | فقط `editor` لازم است (بخش ۴) |
| `observe()` | از چارچوب پایه | فقط‌خواندنی؛ پیش‌نویس، رونوشت و فوکوس تغییر نمی‌کنند |
| `diagnose()` | از چارچوب پایه | `nova.diagnose/1`؛ بدون متن پیام |
| `writeDraft(text)` | `MessengerAdapter` | همان `write`؛ پیش‌نویس انسانی را بازنویسی نمی‌کند |
| `send()` | از چارچوب پایه | فقط بعد از نوشتن؛ یک‌بار؛ روی Fixture |
| `readLastMessage()` | `MessengerAdapter` | جدیدترین پیام **ورودی** چت، یا `null` |

نام‌ها: `writeDraft` و `readLastMessage` در `SiteAdapter` نیستند. `writeDraft` همان `write` است و `readLastMessage` یک خواندن ساده است. `readLastReply` (جفت‌سازی با پیام ارسال‌شده) همچنان برای Orchestrator است.

## ۴. تصمیم‌های طراحی

- **فقط `editor` لازم است.** دکمهٔ ارسال در بعضی طرح‌ها فقط بعد از تایپ ظاهر می‌شود. اگر لازم بود، چت خالی «خراب» گزارش می‌شد (همان مشکلی که در Commit 7 برای Gemini ثبت شد).
- **صفحهٔ ورود = کار انسان.** اگر `signedOut` پیدا شود، `capabilityCheck` و `write` خطای `HumanInterventionRequired` می‌دهند. Orchestrator آن را `WAITING_FOR_USER` می‌کند و مدیر باید وارد شود. Nova هرگز وارد نمی‌شود.
- **ترتیب بررسی در `write`.** بررسی صفحهٔ ورود قبل از جستجوی editor انجام می‌شود. این ترتیب در تست پیدا شد: قبلاً صفحهٔ ورود «editor پیدا نشد» (`AdapterDegraded`) گزارش می‌کرد.
- **`readLastMessage` بدون جفت‌سازی.** در چت پیام‌رسان، ممکن است بعضی پیام‌ها بی‌پاسخ بمانند. جفت‌سازی سخت‌گیرانهٔ چت AI اغلب جواب نمی‌داد.
- **هیچ‌کدام از سلکتورها در کد Adapter نیستند.** همه در `locators.ts` هستند. تست `no site adapter file contains selector text` فهرست را پوشش می‌دهد.

## ۵. ریسک‌های باز (مهم)

1. **چت هدف.** Nova روی چتی که در تب باز است می‌نویسد و ارسال می‌کند. نام چت را نمی‌خواند، چون داده شخصی است و نباید در لاگ یا مدل برود. پس مدیر باید چت درست را باز کند. قبل از هر ارسال زنده باید راهی برای تأیید چت انتخاب شود (ردیف ۴۰).
2. **پیام‌ها ذخیره می‌شوند.** متن پاسخ‌های پیام‌رسان (`readLastReply` و `readLastMessage`) مثل پاسخ‌های چت در جدول پیام‌ها ذخیره می‌شود. ممکن است داده شخصی باشد. گزارش‌ها و Timeline متن را نشان نمی‌دهند (تست‌ها این را کنترل می‌کنند).
3. **ارسال به آدم.** پیام‌رسان‌ها به انسان واقعی می‌روند. هر ارسال از همان دروازهٔ تأیید (`ApprovalPort`) می‌گذرد، مثل چت AI.
4. **سلکتورها و hostها کاندید هستند.** در `live-check` و قبل از هر استفادهٔ زنده باید روی لپ‌تاپ مدیر کالیبره شوند (ردیف‌های ۳۷ تا ۳۹).
5. **متن زمان و نام در حباب پیام.** `readLastMessage` متن `textContent` حباب را می‌خواند. اگر حباب ساعت یا نام فرستنده داشته باشد، به متن پیام اضافه می‌شود (ردیف ۴۱).

## ۶. خارج از این Commit

- **ورود (Login).** Nova هیچ‌وقت وارد نمی‌شود. فقط تشخیص صفحهٔ ورود هست.
- **Import Contact**، **Upload File**، **عملیات انبوه**: پیاده‌سازی و تست نشده‌اند.
- **تماس زنده**: انجام نشده.

## ۷. تست‌ها

- `npm test`: **۲۹۰ از ۲۹۰ قبول**، exit 0. `tsc --noEmit` با پرچم‌های strict بدون خطا.
- ۴۵ تست جدید. بیشتر تست‌های هر Adapter (با یک مجموعه برای هر سه): capability، کمبود `editor` بدون دکمهٔ ارسال، تغییر صفحه، صفحهٔ ورود (و ورود مدیر)، میزبان جعلی، نوشتن و ارسال و خواندن، `send` بدون پیش‌نویس، پیش‌نویس انسانی محفوظ، پیش‌نویس تکراری یک‌بار، `observe` فقط‌خواندنی، `diagnose` بدون متن، `readLastMessage` فقط‌خواندنی.
- گردش چندسایتی با شش Adapter: تأیید (یک توقف)، صفحهٔ ورود Rubika (توقف دوم)، بازراه‌اندازی بین دو توقف، ارسال تلگرام فقط یک بار، Timeline، Notices، Health، Metrics.

## ۸. هنوز تأیید نشده (فقط با اجازهٔ صریح مدیر)

- سلکتورهای هر سه پیام‌رسان روی سایت واقعی (ردیف‌های ۳۷ تا ۳۹).
- hostهای هر سه (`web.telegram.org`، `web.rubika.ir`، `web.eitaa.com`). کاندید هستند.
- اثرانگشت DOM (`fingerprint: null`) برای هر سه.
- تأیید چت هدف قبل از ارسال زنده (ردیف ۴۰).
- تست زنده با حساب واقعی: ممنوع تا اجازهٔ صریح مدیر.
