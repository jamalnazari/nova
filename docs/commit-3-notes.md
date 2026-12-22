# Commit 3 — BrowserAdapter روی Chrome نصب‌شده (CDP) و Session Guard

سند مشخصات: [`product-spec-v0.1.md`](./product-spec-v0.1.md) · Commit قبلی: [`commit-2-notes.md`](./commit-2-notes.md) · موارد باز: [`open-items.md`](./open-items.md)

**این Commit هیچ پیامی ارسال نمی‌کند، هیچ حساب یا نشستی را لمس نمی‌کند و تست زنده ندارد.** تمام تست‌ها روی مرورگر ساختگی (fake CDP) اجرا می‌شوند.

---

## ۱. چه چیزی ساخته شد

| فایل | نقش |
|---|---|
| `src/browser/playwright-browser-controller.ts` | `BrowserController` روی `playwright-core` از طریق CDP به Chrome نصب‌شده وصل می‌شود. `listTabs`، `readText`، `evaluate`، `press`، اتصال دوباره و `capabilityCheck()` فقط‌خواندنی |
| `src/browser/session-guard.ts` | قواعد امنیتی: endpoint محلی، allowlist میزبان، فیلتر اسکریپت، حذف query و fragment از URLها |
| `src/browser/demo.ts` | دموی Commit 3: فهرست تب‌ها و ۲۰ خط آخر یک تب مجاز (فقط خواندن) |
| `src/core/errors.ts` | `TransientError` و `SessionGuardError`؛ `isRetryable()` اکنون فهرست سفیدِ صریح است |
| `src/core/contracts.ts` | `ContactCapability` جدا از `ProviderCapability` (نکتهٔ ۱ Gemini) |
| `tests/browser-controller.test.ts`، `tests/session-guard.test.ts` | ۲۳ تست جدید روی Chrome ساختگی |
| `tests/architecture-guard.test.ts` | `playwright-core` فقط در `src/browser`؛ هسته هیچ import از `src/browser` ندارد |

**وابستگی جدید:** `playwright-core@^1.66.1` (فقط کتابخانهٔ CDP؛ دانلود مرورگر ندارد).

---

## ۲. قواعد Session Guard

1. **endpoint باید روی همین ماشین باشد** (`127.0.0.1`، `localhost` یا `::1`). remote debugging از شبکه رد می‌شود.
2. **عملیات روی محتوای تب** (`readText`، `evaluate`، `press`) فقط روی تب‌های میزبان allowlist انجام می‌شود. allowlist به‌صورت صریح داده می‌شود؛ خالی یعنی هیچ محتوایی خوانده نمی‌شود. `evilchatgpt.com` با `chatgpt.com` مطابقت ندارد.
3. **اسکریپت‌های حساس رد می‌شوند:** `document.cookie`، `localStorage`، `sessionStorage`، `indexedDB`، `navigator.credentials`، `fetch`، `XMLHttpRequest`، `WebSocket`، `chrome.`، `import()`. اسکریپت بیشتر از ۴۰۰۰ نویسه هم رد می‌شود.
4. **URL در خروجی و لاگ فقط origin + path است.** query و fragment (جایی که توکن‌ها معمولاً هستند) هرگز بیرون نمی‌آیند.
5. **Chrome مدیر بسته نمی‌شود.** `disconnect()` فقط ارجاع را رها می‌کند.
6. **خطاها استاندارد هستند:**

| وضعیت | خطا | رفتار |
|---|---|---|
| Chrome در دسترس نیست | `AdapterDegradedError` (پیام عمومی؛ endpoint و توکن در پیام نیستند) | توقف |
| اتصال در میانهٔ کار قطع شد | `AdapterDegradedError` و اتصال مجدد در فراخوانی بعدی | توقف |
| تب دیگر باز نیست | `AdapterDegradedError` | فهرست تب‌ها دوباره گرفته شود |
| Timeout | `TransientError` | تکرار مجاز |
| تب یا اسکریپت خارج از قاعده | `SessionGuardError` | بدون تکرار |

---

## ۳. شناسهٔ تب و اتصال دوباره

- شناسهٔ تب (`tab-1`، `tab-2`…) برای هر صفحه ثابت می‌ماند تا وقتی همان صفحه باز است.
- بعد از اتصال دوباره، صفحه‌ها اشیای جدید هستند و شناسه‌ها دوباره ساخته می‌شوند. فراخوان باید فهرست را دوباره بگیرد؛ شناسهٔ قدیمی با `AdapterDegradedError` رد می‌شود.

---

## ۴. نکات Gemini و پیشنهادهای ChatGPT

| مورد | وضعیت |
|---|---|
| ۱) `ContactAdapter.capabilityCheck()` نوع اختصاصی خودش را دارد | ✅ `ContactCapability` |
| ۲) `isRetryable()` محدودتر و صریح‌تر | ✅ فقط `RateLimitedError` و `TransientError`؛ خطای ناشناخته تکرار نمی‌شود |
| Capability نسخه‌بندی‌شدهٔ مرورگر (گزارش Gemini) | ✅ `capabilityCheck()` نسخه کنترلر، نسخه قرارداد و نسخه Chrome را برمی‌گرداند |
| Error code constants (ChatGPT) | ✅ هر خطا `code` دارد؛ ثابت‌های جداگانه در Commit بعد |
| Event payload version، Event correlation (ChatGPT) | ⏳ برای Commit 5 (Router و Queue) نگه داشته شد |

---

## ۵. آنچه عمداً نیست

- هیچ پیامی ارسال نمی‌شود و هیچ مرورگر واقعی در این sandbox اجرا نشد (Chrome در محیط نصب نیست و دانلود مرورگر از میزبان مجاز نیست).
- تست زنده فقط روی لپ‌تاپ مدیر و با اجازهٔ صریح او انجام می‌شود (بخش ۶).
- ChatGPTAdapter و Locator Registry نسخه‌بندی‌شده در Commit 4 هستند.

---

## ۶. تست زنده روی لپ‌تاپ مدیر (فقط با اجازهٔ صریح)

۱. یک **پروفایل جدا** برای Nova بسازید؛ از پروفایل اصلی که حساب‌ها در آن وارد شده‌اند استفاده نکنید.
۲. Chrome را با پورت محلی باز کنید:
   ```bash
   google-chrome --remote-debugging-port=9222 --user-data-dir=/path/to/nova-profile
   ```
۳. یک صفحهٔ عمومی تستی باز کنید (مثلاً `example.com`) و فقط همان میزبان را allowlist کنید:
   ```bash
   NOVA_BROWSER_ALLOWED_HOSTS=example.com npm run browser-demo
   ```
۴. خروجی باید فهرست تب‌ها و ۲۰ خط آخر تب مجاز را نشان دهد. هیچ تب دیگری خوانده نمی‌شود.

---

## ۷. نتیجه تست‌ها

`npm test` → ۷۵ تست، ۷۵ سبز، ۰ شکست.
`npm run browser-demo` بدون Chrome → پیام روشن `AdapterDegradedError` (بدون نشت endpoint).
