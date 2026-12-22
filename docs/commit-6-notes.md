# Commit 6 — اولین Integration چندسایتی

**هدف معماری (پیشنهاد ChatGPT، دستور مدیر):** اثبات اینکه معماری واقعاً چندسایتی است: یک Workflow واقعی بین سه Adapter، با Router، Queue، Browser، Contracts، Timeline و Replay، بدون تغییر در رفتار Core.

**وضعیت:** کد و تست‌ها کامل (161/161). هیچ تست زنده‌ای انجام نشده؛ فقط Mock و fixture.

## ۱. Core چه تغییری کرد؟
- **تغییر رفتاری:** یک مورد (اصلاح‌شده در Commit 7 از نظر مستندات). در Commit 6 یک تغییر رفتاری در Core رخ داد: Adapter نصب‌نشده از `FAILED` به `WAITING_FOR_USER` رفت (بخش ۳، مورد ۳). این تغییر در `orchestrator.ts` و تست آن است. پیش از این، همین سند ادعا می‌کرد که تغییر رفتاری صفر است؛ آن ادعا نادرست بود. بقیهٔ فایل‌های Core که این سند نام برده بود (`router.ts`، `queue.ts`، `contracts.ts`، `errors.ts`) در Commit 6 تغییر رفتاری نداشته‌اند. (تاریخچهٔ Git پس از merge فشرده شده؛ اگر دقیق‌ترین کامیت لازم است، از شمارهٔ PR #6 استفاده کنید.)
- **تغییرات افزایشی:**
  - `notifier.ts`: هر اعلان `v`، `action` و `command` دارد (ساختاریافته). فراخوانان قبلی دست‌نخورده‌اند؛ امضای Sink به `StructuredNotice` تغییر کرد (فقط داخل پروژه استفاده می‌شود).
  - `store.ts`: متدهای فقط‌خواندنی شمارش (`countTasksByState`، `countQueueByStatus`، `countEventsByType`، `countMessagesByAdapterAndStatus`).
  - `health.ts`، `metrics.ts`: فایل‌های جدید، فقط خواندنی.

## ۲. Adapterها
- `src/adapters/common/dom-chat-adapter.ts`: منطق مشترک سایت‌های چت (از ChatGPT استخراج شد). هیچ selector در کد نیست.
- ChatGPT: حالا فقط پیکربندی است (`extends DomChatAdapter`). ۲۵ تست قبلی بدون تغییر سبز ماندند.
- Gemini و Arena: پیکربندی + registry داده. فقط `editor` و `sendButton` از spec هستند؛ بقیه کاندید (ردیف‌های ۲۳ تا ۲۵ open-items).
- دو تفاوت صریح سایت‌ها، به‌صورت گزینه:
  - `transientPanel` (Arena): پنل «Was this task successful?» حالت مورد انتظار است. `capabilityCheck` آن را شکست نمی‌داند؛ `write` خطای گذرا می‌دهد و `recover` دکمهٔ «Keep working» را با متنش پیدا و کلیک می‌کند.
  - `rateLimitNotice`: اگر نشانه ظاهر شد، `send` خطای `RateLimited` می‌دهد و پیش‌نویس می‌ماند.

## ۳. رفتارهایی که تست چندسایتی پیدا کرد و اصلاح شد
1. **پنل باز، بررسی ظرفیت را می‌شکست:** Orchestrator قبل از هر hop ظرفیت را می‌سنجد؛ پنل Arena باعث `FAILED` می‌شد. اصلاح در Adapter: پنل موقت ویژگی `panelOpen` است و شکست نیست.
2. **پیش‌نویس پس از محدودیت نرخ:** نوشتن همان متن دوباره رد می‌شد و Task `FAILED` می‌شد. اصلاح: همان متن پذیرفته می‌شود (idempotent)؛ متن متفاوت هنوز رد می‌شود.
3. **Adapter نصب‌نشده:** پیش‌تر `FAILED` می‌شد. حالا `WAITING_FOR_USER` می‌شود (تست `orchestrator` به‌روز شد).

## ۴. تست چندسایتی (`tests/multisite.test.ts`)
یک Browser با سه تب (ChatGPT، Gemini، Arena). مسیر:
1. Gemini: پیام ارسال نمی‌شود (۳ بار رد محدودیت) → Queue زمان retry می‌گذارد.
2. ChatGPT: مدیر رد می‌کند، بعد تأیید؛ پاسخ دیرتر می‌رسد → `WAITING_FOR_USER`.
3. Arena: پنل بعد از پاسخ باز می‌شود.
4. Gemini: عنوان (پاسخ Arena را می‌گیرد).
5. Arena: پنل باز است؛ `Keep working` → ارسال.

وسط کار **ری‌استارت** می‌شود (Adapterهای تازه). در ادامه پاسخ ChatGPT خوانده می‌شود و پیام ChatGPT دوباره ارسال نمی‌شود.

بررسی‌ها: متن دقیق هر سایت به ترتیب، هر پیام یک بار، Timeline (۵ ارسال، ۵ پاسخ، ۳ توقف، ۲ resume، ۲ رد شدن hop)، اعلان‌ها با action، Health ok با پنل باز، Metrics، و نبودن متن پیام در Timeline و گزارش وضعیت.

## ۵. گزارش‌ها
- `buildHealthReport(store, adapters)`: `ok`، توقف اضطراری، شمارش Task و صف، و وضعیت هر سایت (در دسترس، آماده، پنل باز، locatorهای گم‌شده). آداپتورِ خراب گزارش می‌شود و گزارش متوقف نمی‌شود.
- `buildMetrics(store, since?)`: شمارش event، پیام (به تفکیک سایت و وضعیت) و Task. فقط عدد.
- `ops metrics [--since <ISO>]`. Health در CLI نیست (ردیف ۲۶).

## ۶. امنیت و داده
- هیچ selector در کد Adapterها نیست (تست نگهبان روی همهٔ فایل‌های Adapter).
- هیچ متن پیام در Timeline، گزارش وضعیت، Health، Metrics یا اعلان نیست (تست‌ها).
- هیچ تست زنده‌ای، هیچ حساب واقعی، هیچ داده شخصی.

## ۷. آنچه هنوز نیست
- تأیید زنده selectorهای Gemini و Arena (ردیف‌های ۲۳ تا ۲۵). **تست زنده فقط با اجازهٔ مدیر و روی لپ‌تاپ او.**
- Runner زنده روی Chrome واقعی (ردیف ۲۰).
- کانال اعلان نهایی (ردیف ۴).
- تشخیص نسخهٔ DOM با اثرانگشت (هنوز فقط locatorهای `required`).
