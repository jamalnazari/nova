# راهنمای مدیر: بررسی زنده فقط‌خواندنی و selectorهایی که باید روی Chrome واقعی تأیید شوند

**وضعیت:** این راهنما برای اجرا روی لپ‌تاپ مدیر نوشته شده و **هنوز اجرا نشده است**. هیچ تست زنده‌ای روی حساب واقعی (ChatGPT، Gemini، Arena) در Commit 7 انجام نشده است. اجرای آن فقط با اجازهٔ صریح مدیر است.

## ۱. قبل از شروع
- `npm run live-check` فقط **می‌خواند**. هیچ پیامی تایپ، ارسال یا کلیک نمی‌شود. فهرست تب‌ها و خواندن صفحه را انجام می‌دهد.
- کوکی، توکن، رمز و محتوای گفتگو خوانده یا ذخیره **نمی‌شود**. خروجی فقط نام host، وجود عنصرها، شمارش نوبت‌ها و اثرانگشت DOM است.
- فقط روی لپ‌تاپ مدیر اجرا کنید، نه در CI و نه روی سرور.
- از یک پروفایل جدا برای Chrome استفاده کنید. پورت دیباگ را فقط روی `127.0.0.1` باز کنید.

## ۲. آماده‌سازی
1. Chrome را با remote debugging و یک پروفایل جدا اجرا کنید (دستور دقیق را از مستندات Chrome برای سیستم‌عامل خود بگیرید؛ پورت پیش‌فرض این پروژه `9222` است).
2. در همین پروفایل سه تب باز کنید و وارد حساب مدیر شوید: `chatgpt.com`، `gemini.google.com` و `arena.ai` (یا `lmarena.ai`).
3. در هر تب یک گفتگو باز کنید که کادر پیام آن **خالی** باشد. هیچ پیامی تایپ نکنید.
4. در ریشهٔ پروژه اجرا کنید (خروجی را بیرون از مخزن بنویسید تا وارد Git نشود):

```
NOVA_CDP_URL=http://127.0.0.1:9222 npm run live-check > ~/nova-live-check.json
```

اگر `NOVA_CDP_URL` تنظیم نشده باشد، برنامه با کد ۲ و پیام راهنما خارج می‌شود و اتصال نمی‌زند.

## ۳. خواندن خروجی
برای هر سایت یک بلوک `sites[]` است:

| فیلد | معنی | انتظار در کادر خالی |
|---|---|---|
| `tab.found` | تب سایت باز است | `true` |
| `page.editor` | کادر پیام پیدا شد | `true` |
| `page.sendButton` | دکمهٔ ارسال پیدا شد | `true` (اگر `false` بود، یادداشت کنید) |
| `page.sendEnabled` | دکمهٔ ارسال فعال است | `false` (کادر خالی است) |
| `page.panelOpen` | پنل روی صفحه باز است | `false`؛ در Arena پنل «Was this task successful?» مجاز است |
| `page.generating` | سایت در حال پاسخ است | `false` |
| `page.userTurns` / `assistantTurns` | تعداد پیام‌های کاربر و پاسخ | مطابق گفتگوی باز |
| `missingRequired` | نام locatorهای الزامی که پیدا نشدند | `[]` |
| `fingerprint.value` | اثرانگشت ساختار DOM | برای کالیبراسیون (بخش ۴) |

اگر `tab.found` برابر `false` بود، آن سایت را باز کنید و دوباره اجرا کنید. اگر `missingRequired` خالی نبود، Nova آن Adapter را پیش از هر کاری `AdapterDegraded` می‌داند؛ این درست است و نشانهٔ تغییر سایت است.

## ۴. کالیبراسیون اثرانگشت (فقط بعد از تأیید selectorها)
1. مقدار `fingerprint.value` هر سایت را از خروجی بردارید.
2. آن را در فایل locators همان سایت در فیلد `fingerprint` بگذارید (به‌جای `null`) و `registryVersion` را بالا ببرید. فایل‌ها: `src/adapters/chatgpt/locators.ts`، `src/adapters/gemini/locators.ts`، `src/adapters/arena/locators.ts`.
3. اجرای زنده را با `requireFingerprint: true` روشن کنید. تا این کار نشده، اثرانگشت کالیبره‌نشده در اجرای زنده پذیرفته نمی‌شود.
4. `npm run live-check` را دوباره اجرا کنید. باید `fingerprint.matches` برابر `true` شود.

اثرانگشت به ساختار DOM حساس است. با به‌روزرسانی سایت، `matches` برابر `false` می‌شود و Nova پیش از هر کاری متوقف می‌شود. این یک هشدار ایمنی است، نه خطای نرم‌افزار. در این حالت دوباره کالیبره کنید.

## ۵. selectorهایی که باید روی Chrome واقعی تأیید شوند
وضعیت: **spec** یعنی از مشخصات پروژه (بخش ۴.۳) آمده؛ **کاندید** یعنی حدسی و تأییدنشده است.

### ChatGPT (`chatgpt.com`)
| نام | selector فعلی (خلاصه) | چه چیزی را باید ببینید | وضعیت |
|---|---|---|---|
| `editor` | `div#prompt-textarea[contenteditable]` یا `.ProseMirror` | کادر پیام پیدا شود و متن تایپ‌شده در آن بماند | کاندید |
| `sendButton` | `data-testid="send-button"` یا `aria-label` انگلیسی | دکمه روی کادر خالی غیرفعال باشد و پس از تایپ فعال شود | کاندید |
| `stopButton` | `data-testid="stop-button"` | فقط هنگام پاسخ‌دادن ظاهر شود و بعد از پاسخ برود | کاندید |
| `userTurn` / `assistantTurn` | `[data-message-author-role]` | نقش پیام‌ها درست تشخیص داده شود | کاندید |
| `blockingPanel` / `dismissPanel` | `[role="dialog"]` | در حالت عادی پنلی باز نباشد | کاندید |

ChatGPT فقط `editor` را الزامی دارد.

### Gemini (`gemini.google.com`)
| نام | selector فعلی (خلاصه) | چه چیزی را باید ببینید | وضعیت |
|---|---|---|---|
| `editor` | `rich-textarea div[contenteditable]` | کادر پیام پیدا شود | spec |
| `sendButton` | `aria-label` فارسی «ارسال کردن پیام» | **زبانی است.** باید یک ویژگی مستقل از زبان پیدا شود (مثلاً `data-*` یا نقش). اگر پیدا نشد، همین مورد را گزارش کنید؛ حدس نزنید. | spec (با اشکال) |
| `sendButton` روی کادر خالی | — | آیا دکمه روی کادر خالی **وجود دارد**؟ اگر نه، `sendButton` باید از `required` حذف شود | باز |
| `stopButton` | `aria-label` فارسی/انگلیسی «توقف» | فقط هنگام پاسخ ظاهر شود | کاندید |
| `userTurn` / `assistantTurn` | `user-query` / `model-response` | تگ‌ها درست باشند | کاندید |
| `blockingPanel` / `dismissPanel` | `[role="dialog"]` با دکمهٔ «Close» یا «بستن» | دکمهٔ بستن با همین برچسب باشد | کاندید |
| `rateLimitNotice` | `[data-testid="rate-limit-notice"]` | نشانهٔ محدودیت نرخ چیست؟ | کاندید (ردیف ۲۵) |

Gemini هم `editor` و هم `sendButton` را الزامی دارد.

### Arena (`arena.ai` و `lmarena.ai`)
| نام | selector فعلی (خلاصه) | چه چیزی را باید ببینید | وضعیت |
|---|---|---|---|
| `editor` | `div.tiptap.ProseMirror` | کادر پیام پیدا شود | spec |
| `sendButton` | `aria-label="Send message"` | روی کادر خالی غیرفعال و پس از تایپ فعال شود | spec |
| `stopButton` | `aria-label="Stop"` یا «Stop generating» | فقط هنگام پاسخ ظاهر شود | کاندید |
| `userTurn` / `assistantTurn` | `[data-turn-role]` | مقدار نقش درست باشد | کاندید |
| پنل بازخورد | `[role="dialog"]` یا `[data-testid="task-feedback"]` | پنل «Was this task successful?» پس از پاسخ ظاهر شود | کاندید |
| دکمهٔ ادامه | دکمه‌ای که متنش شامل «Keep working» است | متن دقیق دکمه چیست؟ (تطبیق با شامل بودن متن انجام می‌شود) | کاندید |
| `rateLimitNotice` | `[data-testid="rate-limit-notice"]` | نشانهٔ محدودیت نرخ چیست؟ | کاندید (ردیف ۲۵) |
| میزبان‌ها | `arena.ai`، `lmarena.ai` | کدام آدرس واقعاً استفاده می‌شود؟ | کاندید |

## ۵ب. کالیبراسیون (Commit 11): گزارش، اسنپ‌شات و چت هدف

این بخش فقط‌خواندنی است. هیچ پیامی تایپ، کلیک یا ارسال نمی‌شود.

۱. Chrome را با remote debugging باز کنید و تب‌های سایت‌ها را باز نگه دارید.
۲. برای هر پیام‌رسان یک چت تستی اختصاصی با یک عنوان توافق‌شده بسازید (مثلاً `NOVA-TEST-CHAT-1`). **از نام یک مخاطب واقعی استفاده نکنید.** سپس متغیر محیطی را تنظیم کنید:
   - `NOVA_TARGET_TELEGRAM_WEB`، `NOVA_TARGET_RUBIKA_WEB`، `NOVA_TARGET_EITAA_WEB`
   - در همان پوسته‌ای که `npm run calibrate` را اجرا می‌کنید تنظیم کنید (`export` در لینوکس/مک، `set` در ویندوز). Nova فایل `.env` نمی‌خواند. Nova عنوان چت را نمی‌خواند؛ فقط در صفحه مقایسه می‌کند و جواب بله/خیر می‌دهد.
۳. گزارش بگیرید:

```
NOVA_CDP_URL=http://127.0.0.1:9222 npm run calibrate
```

۴. برای ثبت یک نسخهٔ selectorها و اثرانگشت، با `--save` اجرا کنید. فایل‌ها در `data/calibration/` می‌روند (git ignore است). اگر صفحه ورود باشد یا چت هدف نباشد، ذخیره نمی‌شود.
۵. برای آزمودن selectorهای جدید بدون ویرایش کد، فایل اسنپ‌شات را با `--registry` بدهید:

```
NOVA_CDP_URL=... npm run calibrate -- --registry data/calibration/telegram-web-0.1.0-xxxxxxxx.json
```

۶. گزارش هر سایت این موارد را نشان می‌دهد: نسخهٔ adapter و registry، وضعیت اثرانگشت، وضعیت selectorها (`ok`، `missing`، `ambiguous`، `invalid`)، وضعیت چت هدف (`match`، `mismatch`، `no-title`، `not-configured`) و نتیجهٔ capability check.

**هشدار:** `ambiguous` یعنی یک selector بیش از یک عنصر پیدا کرده است. قبل از تأیید، آن را محدودتر کنید. `mismatch` یعنی باز بودن چت اشتباه است. چت درست را باز کنید، سپس دوباره اجرا کنید.

## ۶. چک‌لیست بعد از بررسی
- [ ] `tab.found` برای هر سه سایت `true` است.
- [ ] `missingRequired` خالی است (یا دلیلش ثبت شده).
- [ ] `page.sendEnabled` در کادر خالی `false` است.
- [ ] هیچ پیامی تایپ یا ارسال نشده (کادرها خالی مانده‌اند).
- [ ] نام selectorهایی که تغییر کرده‌اند در `docs/open-items.md` ثبت شده‌اند.
- [ ] تغییری در selectorها انجام نشده است، مگر با تأیید مدیر و افزایش `domVersion` و `registryVersion`.
- [ ] خروجی JSON (بدون پیام) برای تیم فرستاده شده است.

## ۷. چیزهایی که این راهنما پوشش نمی‌دهد
- Draft Mode (نوشتن متن بدون ارسال): هنوز روی سایت واقعی تست نشده. ارسال فقط با `Router.approveSend` انجام می‌شود.
- اجرای خودکار (Runner زنده): ردیف ۲۰ در `docs/open-items.md`. فعلاً منتظر اجازهٔ مدیر است.
- محدودیت نرخ و پنل بازخورد Arena: فقط روی fixture تست شده‌اند.
