# Commit 4 — ChatGPT adapter (mock/fixture only)

**وضعیت:** کد و تست‌ها کامل؛ تست زنده انجام نشده (مدیر در استراحت؛ طبق دستور فقط Mock/Fixture).

## فایل‌ها
- `src/adapters/chatgpt/locators.ts` — Locator Registry نسخه‌بندی‌شده (داده، نه منطق). `domVersion` را هنگام تغییر DOM بالا ببرید.
- `src/adapters/chatgpt/chatgpt-adapter.ts` — ChatGptAdapter (`SiteAdapter`). فقط از `BrowserController` استفاده می‌کند و Playwright را import نمی‌کند.
- `tests/fixtures/fake-chatgpt.ts` — صفحهٔ شبیه ChatGPT در jsdom با سوییچ‌های خطا (دکمهٔ Send غیرفعال، پاسخ دیرهنگام، پاسخ گم‌شده، کلیک گم‌شده، پنل مسدودکننده، editor با تأخیر).
- `tests/chatgpt-adapter.test.ts` — تست‌های جریان و معیارهای پذیرش.

## قوانین ایمنی
- `write` فقط در editor خالی تایپ می‌کند؛ اگر متنی هست، هرگز بازنویسی نمی‌کند (`HumanInterventionRequired`).
- متن پیام از طریق `insertText` وارد می‌شود و هرگز داخل اسکریپت صفحه قرار نمی‌گیرد.
- `send` بعد از خطای گذرا، **قبل از هر کلیک دوباره** صفحه را بررسی می‌کند: اگر پیام در صفحه باشد، کلیک نمی‌کند. این بند باز بودن شمارهٔ ۱ را می‌بندد.
- `readLastReply` فقط پاسخی را برمی‌گرداند که بعد از پیامی با همان hash (prefix نرمال‌شده) آمده باشد. پاسخ قدیمی هرگز برگردانده نمی‌شود.
- `recover` هرگز Send نمی‌زند؛ پنل را می‌بندد، منتظر editor می‌ماند و دکمهٔ گیرکرده را با input بیدار می‌کند.
- `diagnose` فقط شمارش و پرچم برمی‌گرداند، بدون متن پیام.

## Orchestrator
- backoff نمایی: پایه × 2^(n−1)، سقف ۸ برابر؛ `retryAfterMs` در RateLimited اولویت دارد.
- تست‌ها: پیام‌ها شناسهٔ یکتا دارند؛ Draft/Approval بدون تأیید چیزی نمی‌نویسد و نمی‌فرستد؛ timeout به `WAITING_FOR_USER` می‌رسد و کرش نمی‌کند.

## باز
- selectorها روی سایت واقعی تأیید نشده‌اند (شمارهٔ ۱۷ در `open-items.md`).
- تست زنده روی لپ‌تاپ مدیر فقط با اجازهٔ صریح او.
