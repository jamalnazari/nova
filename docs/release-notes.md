# Release Notes — Nova

این فایل تغییرات مهم و ناسازگار (breaking) را ثبت می‌کند تا آداپتورها و مصرف‌کننده‌های قرارداد بدانند چه چیزی عوض شده است. یادداشت کامل هر Commit در `docs/commit-<n>-notes.md` است.

## Commit 17 — 2026-12-23

### یکسان‌سازی رفتار همهٔ بازیابی‌ها (open item 52)

- هر بازیابی (recovery) در مسیر write یا send — چه از گیت عملیاتی (`checkOperational`) و چه از مسیر خطا (`recoverOnError`) — دیگر به ادامهٔ خودکار آن hop یا ارسال منتهی نمی‌شود. Task با `WAITING_FOR_USER` متوقف می‌شود و ادامه فقط با `resume` مدیر و تأیید تازه است.
- `RateLimitedError` مثل قبل یک refusal است، نه صفحهٔ خراب: `recover()` برای آن صدا زده نمی‌شود و صف طبق `retryAfterMs` دوباره تلاش می‌کند.
- هر بار `recover()` تلاش شود، تأیید ارسال/پیش‌نویس آن پیام مصرف می‌شود (`Store.spendSendApproval`)؛ پس در Draft Mode تأیید پیش‌نویس جدید و بیرون از Draft Mode پرسش تازهٔ `ApprovalPort` لازم است.
- `SendNotSentError` (رد پیش از کلیک) همچنان پیام را `draft` نگه می‌دارد؛ خطای گذرای send ممکن است ارسال شده باشد، پس پیام `failed` می‌ماند و مسیر تأیید resend را می‌رود.
- جزئیات: `docs/commit-17-notes.md`.

## Commit 16 — 2026-12-22

### ⚠️ Breaking: `CONTRACT_VERSION = 2.0.0`

- `operationalStatus()` و `recover()` عضو اجباری `SiteAdapter` شدند. هر آداپتور بیرونی که با قرارداد 1.x نوشته شده باشد باید این دو متد را پیاده کند؛ در غیر این صورت پیش از هر نوشتن با خطای Contract version mismatch رد می‌شود.
- همهٔ شش آداپتور داخلی (`chatgpt`، `gemini`، `arena`، `telegram-web`، `rubika-web`، `eitaa-web`)، `MockSiteAdapter` و Browser Controller نسخه را از `CONTRACT_VERSION` می‌گیرند و v2 هستند.
- `PROVIDER_CONTRACT_VERSION` جدا است و روی `1.0.0` باقی ماند.
- پرچم `--allow-new-chat` (پیش‌فرض خاموش) تنها راه اجازهٔ New chat در بازیابی Arena است؛ بدون آن هرگز New chat زده نمی‌شود.
- بازیابی در گیت عملیاتی (Continue / Reconnect / New chat) همیشه به `WAITING_FOR_USER` ختم می‌شود؛ در همان hop نه تایپ، نه کلیک، نه پرسش تأیید.
- `Store.spendSendApproval(messageId, now)` اضافه شد: تأیید یک پیام را مصرف می‌کند تا بعد از بازیابی، تأیید قبلی دوباره به کار نرود.
- جزئیات: `docs/commit-16-notes.md`.

## پیش از Commit 16

- `CONTRACT_VERSION = 1.0.0` (از Commit 2).
