# Commit 9 — لایهٔ Provider واقعی (با کلید رایگان)

**هدف:** یک لایهٔ Provider مستقل که Nova بتواند برای تولید متن از یک API مدل استفاده کند، بدون اینکه SiteAdapterها به API مدل وابسته شوند. پیشنهاد ChatGPT مبنا بود؛ مدیر در استراحت است.

**وضعیت:** کد و تست کامل. فقط Mock، fixture و یک سرور HTTP محلی (`127.0.0.1`). **هیچ تست زنده‌ای روی حساب یا کلید واقعی انجام نشده است.** sandbox هم دسترسی به سرویس مدل ندارد.

## ۱. آنچه ساخته شد

| فایل | کار |
|---|---|
| `src/core/contracts.ts` | قرارداد `Provider` با `generate`، `stream`، `healthCheck`، `listModels`؛ `PROVIDER_CONTRACT_VERSION = '1.0.0'` (جدا از `CONTRACT_VERSION`) |
| `src/core/errors.ts` | کدهای جدید: `PROVIDER_AUTH`، `PROVIDER_REJECTED`، `PROVIDER_NOT_CONFIGURED`، `NOT_IMPLEMENTED`، `PROVIDER_EXHAUSTED` و کلاس‌های متناظر |
| `src/core/provider-registry.ts` | ثبت Providerها، انتخاب بر اساس نام، retry و failover. عمومی است و هیچ Provider مشخصی را نمی‌شناسد |
| `src/providers/api-key.ts` | خواندن کلید از محیط یا فایل محلی؛ کلاس `ApiKey` که مقدارش در `String`، `JSON` و `util.inspect` پنهان است |
| `src/providers/openai-compatible.ts` | Provider برای هر API سازگار با فرمت OpenAI (`/chat/completions`، `/models`، Bearer) |
| `src/providers/config.ts` | تنظیمات از محیط؛ پیش‌فرض: Groq (رایگان) |
| `src/core/mock/mock-provider.ts` | Mock با اسکریپت خطا و پاسخ، و با همان قرارداد |
| `src/core/redact.ts` | اصلاح یک باگ (بخش ۷) |
| `tests/providers.test.ts`، `tests/redact.test.ts` | ۴۲ تست جدید (با Mock، fixture و سرور محلی) |

## ۲. مرز Provider و SiteAdapter

- Providerها در لایهٔ مستقل `src/providers/` هستند. `src/adapters/` و `src/core/` هیچ import از `src/providers/` یا SDK مدل ندارند. تست `site adapters and the core never import the provider layer` این را کنترل می‌کند.
- Provider هیچ نوشتنی در دیتابیس، audit، timeline یا event ندارد. تست `the provider layer writes nothing` این را کنترل می‌کند.

## ۳. کلید API

- از **متغیر محیط** `NOVA_PROVIDER_API_KEY` یا از **فایل محلی** که مسیرش در `NOVA_PROVIDER_KEY_FILE` است خوانده می‌شود. جای دیگری خوانده نمی‌شود.
- فایل کلید باید **خارج از مخزن** باشد و فقط صاحبش بتواند بخواند (`chmod 600`). اگر نباشد، Nova خطا می‌دهد و هیچ تماسی نمی‌گیرد.
- کلید در دیتابیس، audit، timeline، لاگ یا پیام خطا نمی‌آید. هدر `Authorization` فقط در درخواست HTTP ساخته می‌شود.
- ریدایرکت با کلید دنبال نمی‌شود (`redirect: 'error'`).
- هیچ کلید واقعی در مخزن نیست. تست `no provider key literal is committed under src` این را کنترل می‌کند.

## ۴. ارائه‌دهندهٔ رایگان

- **Groq** با API سازگار با OpenAI در `https://api.groq.com/openai/v1` (کلید Bearer، مسیر `/chat/completions`). پلن رایگان بدون کارت اعتباری در دسترس است و محدودیت آن با نرخ (RPM/RPD/TPM/TPD) سنجیده می‌شود. منابع: [1](https://freeapihub.com/apis/groq-api)، [2](https://agentdeals.dev/vendor/groq)، [3](https://freellmapi.co/groq-rate-limit).
- **مدل پیش‌فرض:** `openai/gpt-oss-20b`. نام مدل‌ها با زمان عوض می‌شود (مدل‌های قدیمی Llama از پلن رایگان خارج شده‌اند)، پس با `NOVA_PROVIDER_MODEL` قابل تغییر است. قبل از اتکا به یک مدل، `healthCheck` (که فهرست مدل‌ها را می‌خواند) را اجرا کنید.
- **آدرس دیگر:** `NOVA_PROVIDER_BASE_URL`. فقط `https` مجاز است؛ `http` فقط برای `localhost`. آدرس نباید نام کاربری یا رمز داشته باشد.

## ۵. retry و failover

- فقط خطاهای **قابل retry** (`RateLimitedError`، `TransientError`) دوباره امتحان می‌شوند. timeout، خطای شبکه و 5xx از نوع گذرا هستند. 429 از نوع rate limit است.
- 401/403 (کلید رد شده) و 400/404/422 (درخواست رد شده) **هرگز** retry یا failover نمی‌شوند. failover کلید خراب را پنهان می‌کند.
- سقف تلاش به ازای هر Provider: `maxAttempts` (پیش‌فرض ۳). backoff: ۵۰۰ ms، سپس ۱۰۰۰ ms.
- اگر `retry-after` در 429 بیشتر از `maxRetryAfterMs` (پیش‌فرض ۱۰ ثانیه) باشد، Nova صبر نمی‌کند و به Provider بعدی می‌رود.
- `generate` فقط یک فراخوانی خواندنی به API است و هیچ پیامی به سایت ارسال نمی‌کند. بنابراین retry آن خطر ارسال دوبارهٔ پیام را ندارد. هزینهٔ آن سهمیهٔ API است و سقف تلاش برای همین است.
- لاگ تلاش‌ها فقط شامل شناسهٔ Provider، شمارهٔ تلاش و کد خطا است، نه متن خطا.

## ۶. تست‌ها

- `npm test`: **۲۴۵ از ۲۴۵ قبول**، exit 0. `tsc --noEmit` با پرچم‌های strict بدون خطا.
- پوشش‌ها: timeout، rate limit (با retry-after کوتاه و بلند)، کلید نامعتبر (401/403)، retry تا موفقیت، failover، failover که کلید خراب را پنهان نمی‌کند، همهٔ Providerها خراب، health check (موفق، کلید رد شده، مدل ناموجود)، فهرست مدل‌ها، درخواست واقعی روی HTTP محلی، stream (`NOT_IMPLEMENTED`)، کلید در پیام خطا نمی‌آید، فایل کلید در مخزن رد می‌شود، فایل با مجوز باز رد می‌شود.

## ۷. تغییرات Core

- `CONTRACT_VERSION` بدون تغییر ماند، پس هیچ SiteAdapter دوباره ساخته نشد. فقط Provider نسخهٔ جدا (`PROVIDER_CONTRACT_VERSION`) گرفت.
- `Provider.complete` به `generate` تغییر نام یافت. هیچ مصرف‌کنندهٔ بیرونی نداشت؛ تنها `MockProvider` و یک تست آن را صدا می‌زدند.
- **باگ redaction (پیدا شد هنگام تست):** شمارهٔ تلفن در `redactText` بخش‌هایی از UUID را پیدا می‌کرد. حدود ۱٪ شناسه‌های همبستگی (correlation id) خراب می‌شدند و تست `every stored and live event carries the v1 envelope` به‌طور تصادفی شکست می‌خورد. اصلاح: UUID کامل قبل از الگوی تلفن کنار گذاشته و بعد برگردانده می‌شود. شمارهٔ تلفن و ایمیل همچنان پوشانده می‌شوند (تست `tests/redact.test.ts`).

## ۸. هنوز تأیید نشده (فقط با اجازهٔ صریح مدیر)

- **تست زنده با کلید واقعی:** انجام نشده و ممنوع است تا اجازهٔ صریح مدیر.
- **انتخاب نهایی سرویس و مدل** و محل نگهداری کلید: تصمیم مدیر (ردیف ۶ در `open-items.md`).
- **stream:** قرارداد دارد، اما پیاده‌سازی نشده (اولین استفاده `NOT_IMPLEMENTED` می‌دهد).
- **اتصال Provider به Orchestrator:** انجام نشده. Orchestrator هنوز Provider را صدا نمی‌زند.
- **دستور زنده برای مدیر:** در این commit اضافه نشده. `healthCheck` آماده است؛ اجرای آن روی کلید واقعی بعد از اجازهٔ مدیر است.
