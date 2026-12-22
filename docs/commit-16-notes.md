# Commit 16: توقف پس از بازیابی، پرچم New chat و `CONTRACT_VERSION 2.0.0`

برنچ: `arena/17d9652a-nova` (از `main` در `7224b65`، ادغام PR #15)

این Commit سه تصمیم ChatGPT را اعمال می‌کند (Gemini هر سه را تأیید کرد). فقط Fixture و jsdom؛ هیچ تست زنده‌ای انجام نشده و هیچ حساب یا سایت واقعی لمس نشده است.

## ۱. تصمیم‌های اعمال‌شده

1. **New chat فقط با پرچم `--allow-new-chat`.**
   - پیش‌فرض خاموش است. هرگز بر اساس قابلیت Adapter یا به‌صورت خودکار انجام نمی‌شود.
   - `--confirm-live` را جایگزین نمی‌کند. `--allow-new-chat` بدون `--confirm-live` کد خروج ۲ می‌دهد.
   - `RunnerArgs.allowNewChat` پیش‌فرض `false` است و راهنمای استفاده به‌روز شد.
   - `LiveSiteOptions.allowNewChat` فقط به `ArenaAdapter` می‌رسد. بقیهٔ سایت‌ها آن را نادیده می‌گیرند.
   - `main.ts` مقدار را از طریق `runnerLiveOptions` به `createLiveSites` می‌دهد و وضعیت آن را در شروع اجرا چاپ می‌کند.
2. **`CONTRACT_VERSION = 2.0.0` (تغییر ناسازگار).**
   - `operationalStatus()` و `recover()` الزامی‌اند. Adapter بیرونی بدون این دو متد با این نسخه سازگار نیست.
   - شش Adapter (`chatgpt`، `gemini`، `arena`، `telegram-web`، `rubika-web`، `eitaa-web`)، `MockSiteAdapter` و Browser Controller نسخه را از `CONTRACT_VERSION` می‌گیرند. هیچ‌کدام زیر ۲ نیست.
   - `PROVIDER_CONTRACT_VERSION` همان `1.0.0` ماند.
   - این تصمیم جایگزین تصمیم Commit 15 (بخش ۷ همین شاخه، مورد ۲، که نسخه را `1.0.0` نگه می‌داشت) است.
3. **بعد از بازیابی همیشه `WAITING_FOR_USER`.**
   - در `checkOperational`، بعد از `recover()` موفق که وضعیت را `READY` برمی‌گرداند، `HumanInterventionRequiredError` پرتاب می‌شود. این پرتاب پیش از write و پیش از send انجام می‌شود.
   - در همان hop: نه تایپ، نه کلیک، نه پرسش تأیید.
   - با ادامهٔ مدیر، گیت دوباره بررسی می‌شود. بیرون از Draft Mode، `ApprovalPort` دوباره پرسیده می‌شود. در Draft Mode، تأیید پیش‌نویس لازم است.
   - **مسیر retry گذرا تغییر نکرد.** `recoverOnError` داخل یک hop (تلاش دوباره پس از خطای گذرا) بدون تغییر است. این مسیر جدا از گیت عملیاتی است. گیت عملیاتی وضعیت صفحه را قبل از write و send می‌خواند. retry گذرا پس از خطای یک عملیات اجرا می‌شود.

## ۲. گیر پیدا شده هنگام خواندن کد: تأیید ارسال بعد از بازیابی

- در حالت **غیر از Draft Mode**، اگر توقف در مرحلهٔ send رخ دهد، یک ردیف `draft` بدون درخواست ارسال باقی می‌ماند. `alreadyApproved` در این حالت `true` است، پس ادامه می‌توانست بدون تأیید تازه ارسال کند.
- اصلاح: `Store.spendSendApproval(messageId, now)` را `checkOperational` صدا می‌زند. تأیید مصرف می‌شود حتی اگر بازیابی شکست بخورد، چون تأیید برای صفحه‌ای داده شده بود که دیگر همان نیست.
- تستی که این مورد را پوشش می‌دهد: `gate (no Draft Mode): a recovery after the send question asks again on the resume`. `ApprovalPort` قبل از write یک بار پرسیده می‌شود و بعد از ادامه بار دوم؛ تست عدد کل را ۲ می‌خواهد. جهش‌آزمایی این تست را گرفت (بخش ۴).
- در Draft Mode هم تأیید پیش‌نویس با بازیابی مصرف می‌شود: `gate (Draft Mode): an approval given before a recovery is spent`.

## ۳. تغییرها در کد

| فایل | تغییر |
|---|---|
| `src/core/contracts.ts` | `CONTRACT_VERSION` از `1.0.0` به `2.0.0` (با توضیح دلیل) |
| `src/core/orchestrator.ts` | `checkOperational`: بازیابی، سپس مصرف تأیید، سپس توقف اگر بازیابی موفق بود. write با تأیید پیش‌نویس موجود، send با `message.id` |
| `src/core/store.ts` | `spendSendApproval(messageId, now)`: تأیید را مصرف می‌کند؛ اگر ردیفی نیست، با `used_at` می‌سازد |
| `src/runner/runner-args.ts` | `ALLOW_NEW_CHAT_FLAG`، `RunnerArgs.allowNewChat` (پیش‌فرض `false`)، راهنمای استفاده، `runnerLiveOptions` |
| `src/browser/site-set.ts` | `LiveSiteOptions.allowNewChat`؛ فقط Arena آن را می‌گیرد |
| `src/runner/main.ts` | پرچم از `runnerLiveOptions` به `createLiveSites` می‌رود؛ خط وضعیت New chat در شروع چاپ می‌شود |

Adapterها و Browser Controller فایل جدیدی ندارند. آن‌ها نسخه را از `CONTRACT_VERSION` در پایهٔ مشترک (`DomChatAdapter`) و در Controller می‌گیرند؛ تست `contracts` این را برای شش Adapter و Mock بررسی می‌کند.

## ۴. تست‌ها و نتیجه‌ها (Fixture و jsdom؛ بدون تست زنده)

### تغییر انتظارهای قبلی (باید در PR گفته شود)

چهار تست قدیمی انتظار داشتند بعد از بازیابی، متن نوشته و ارسال شود. حالا در همان hop متوقف می‌شوند و بعد از ادامه ارسال می‌کنند:

- `gate: a limit is recovered once, then the hop writes and sends` (اکنون: توقف، بدون تایپ و بدون پرسش تأیید)
- `gate: a recovery before the send keeps the draft` (اکنون: توقف و ادامه؛ تأیید دوباره)
- `gate (Arena fixture): a limit screen is recovered before the write` (اکنون: توقف، سپس ادامه و ارسال)
- `gate (Arena fixture): with permission, the new chat is started` (اکنون: توقف، سپس ادامه و ارسال)

یادداشت: پیش از این گفته شده بود «دو تست»؛ شمارش دقیق چهار مورد است.

### تست‌های جدید (۱۱ مورد)

- `tests/contracts.test.ts`: نسخه ۲٫۰٫۰ برای شش Adapter و Mock؛ `PROVIDER_CONTRACT_VERSION` همان `1.0.0`.
- `tests/operational-gate.test.ts`: دو تست جدید (Draft Mode و غیر Draft Mode) برای مصرف تأیید و شمارش `ApprovalPort`.
- `tests/runner-args.test.ts`: پیش‌فرض خاموش؛ پرچم فقط با خودش روشن می‌شود؛ بدون `--confirm-live` شروع نمی‌شود؛ در راهنما هست؛ و `runnerLiveOptions` پرچم را تا سایت‌ها می‌رساند.
- `tests/runner.test.ts`: فیکسچر Runner با Arena: با پرچم، New chat ← توقف ← ادامه ← پیش‌نویس ← تأیید ← ارسال یک‌بار؛ بدون پرچم، همان صفحه متوقف می‌شود و New chat زده نمی‌شود.

### نتیجه‌ها

- `npm test`: **۴۵۳ از ۴۵۳** (قبلاً ۴۴۲).
- `npm run typecheck` و `tsc --strict`: خروجی صفر.
- جهش‌آزمایی روی `dist/` (پس از هر جهش `npm run build`):

| # | جهش | تست‌هایی که گرفتند |
|---|---|---|
| M1 | توقف بعد از بازیابی حذف شد (ادامه به write) | ۷ خطا در ۴ تست gate و runner |
| M2 | تأیید بعد از بازیابی مصرف نمی‌شود | ۲ تست (Draft و غیر Draft) |
| M3 | `CONTRACT_VERSION` به `1.0.0` برمی‌گردد | ۲ تست contracts/safe-target |
| M4 | پرچم New chat پیش‌فرض روشن | ۱ تست runner-args |
| M5 | Arena پرچم را نادیده می‌گیرد | ۳ تست |
| M6 | `site-set` همیشه New chat را روشن می‌کند | ۱ تست runner |
| M7 | پرچم در `runnerLiveOptions` به `false` تبدیل می‌شود | ۱ تست runner-args |

M7 در نسخهٔ اول جهش‌آزمایی گرفته نشد، چون `main.ts` در تست‌ها اجرا نمی‌شود و خط وضعیت فقط بعد از اتصال Chrome چاپ می‌شود. برای بستن این شکاف، نگاشت پرچم به گزینه‌های سایت به `runnerLiveOptions` منتقل شد و تست مستقیم دارد.

- بررسی فرایند (بدون Chrome واقعی):
  - بدون `--confirm-live`: کد خروج ۲.
  - فقط `--allow-new-chat`: کد خروج ۲.
  - `--confirm-live --allow-new-chat` با Chrome خاموش: کد خروج ۱، بدون خطای برنامه.

## ۵. آنچه انجام **نشد** (عمدی)

- هیچ اجرای زنده‌ای روی Chrome یا سایت واقعی انجام نشد (ردیف ۴۹).
- برچسب و selector دکمه‌های Continue، Reconnect و New chat روی Arena واقعی تأیید نشده‌اند (ردیف ۵۱).
- فرمان CLI برای تأیید پیش‌نویس ساخته نشد (وضعیت ردیف ۴۷ بدون تغییر است: فقط داشبورد).
- مسیر retry گذرا تغییر نکرد و زیر گیت عملیاتی نیست (ردیف ۵۲).

## ۶. محدودیت‌ها

- **New chat گفتگوی Task را جا می‌گذارد.** این هزینه با پرچم صریح پذیرفته می‌شود. اگر پرچم نباشد، Task متوقف می‌ماند.
- **هر بازیابی یک توقف اضافه برای مدیر است.** این رفتار عمدی است (تصمیم ChatGPT). ادامه با `resume` انجام می‌شود.
- **تأیید پیش‌نویس با بازیابی مصرف می‌شود.** مدیر باید دوباره تأیید کند. این هم عمدی است.
- Arena در fixture نوار کناری و حالت Keep-working ندارد؛ این حالت‌ها هنوز تست نشده‌اند.

## ۷. گام‌های بعد

- PR #16 باز و گزارش داده شد.
- تا اجازهٔ صریح مدیر (ردیف ۴۹)، هیچ اجرای زنده‌ای انجام نمی‌شود.
- پیش از اولین اجرای زنده: کالیبراسیون Arena (ردیف ۵۱)، و تصمیم مدیر دربارهٔ retry گذرا (ردیف ۵۲).
