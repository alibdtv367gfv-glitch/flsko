# مهام الوكيل والتصفح بموافقة (Agent Tasks)

> المرحلة 6 في `docs/ARCHITECTURE.md`. منفذة في حزمة الخادم (`server/agent/`)،
> وربط Worker الإنتاج خطوة لاحقة موضحة في الأسفل.

## الفكرة

قبل هذه المرحلة كان `agent.chat` يجيب مرة واحدة: يرسل السؤال إلى المزودات
ويختار أفضل جواب. الآن يستطيع فلسقوا تنفيذ **مهمة حقيقية متعددة الخطوات**:
يخطط، يستخدم أدوات، يقرأ نتائجها، ويعيد التخطيط حتى يصل إلى خلاصة —
بما في ذلك تصفح الإنترنت، لكن **فقط بموافقة صريحة من المستخدم**.

## حلقة الوكيل (`server/agent/runner.ts`)

1. يستقبل `startTask` نص المهمة مع الذكريات والملف الشخصي، وينشئ سجل مهمة
   (الحالة `running`) ثم يشغّل الحلقة في الخلفية؛ يرجع `taskId` فورًا
   ويتابع العميل الحالة عبر `agent.tasks.get`.
2. في كل خطوة يطلب المخطط (النموذج المُدار عبر `invokeLLM` مع `responseFormat`
   `json_object` وخلف قاطع الدائرة `managed-fallback`) ردًا بصيغة JSON فقط:
   - `{"tool": "web_search", "args": {"query": "..."}}` لتنفيذ خطوة، أو
   - `{"final": "..."}` لإنهاء المهمة بخلاصة.
3. تُتحقق كل استدعاء أداة بـ zod (الاسم والوسائط). الرد غير الصالح يُعاد
   إصلاحه مرة واحدة برسالة تصحيح؛ إن بقي غير صالح تفشل المهمة برسالة
   عربية واضحة بدل التخمين.
4. بعد كل أداة تُضاف نتيجتها إلى المحادثة وتُسجل الخطوة (الأداة، ملخص
   الوسائط، ملخص النتيجة، الزمن، النجاح/الفشل) في سجل المهمة.
5. الإلغاء يُحترم بين الخطوات: `agent.tasks.cancel` يوقف الحلقة.

### الحدود

| الحد | القيمة |
|-----|--------|
| خطوات كحد أقصى | 8 |
| مهلة الخطوة الواحدة (تخطيط + أداة) | 25 ثانية |
| المهلة الإجمالية للمهمة | 120 ثانية |
| بدء مهمة جديدة | 5 في الدقيقة لكل حساب |
| نص المهمة | حتى 6000 حرف |

## نموذج الموافقة (`server/agent/consent.ts`)

الافتراضي هو **الرفض**: لا يحدث أي تصفح دون موافقة صريحة.

- عند حاجة خطوة إلى `web_fetch` دون موافقة، تتوقف المهمة بالحالة
  `needs_consent` مع طلب موافقة معلق (يحمل الرابط والنطاق)، ولا يُجلب أي شيء.
- يوافق المستخدم من العميل عبر `agent.tasks.approveConsent` بنطاق:
  - `once`: جلب واحد فقط لهذا الرابط، ثم تُستهلك الموافقة.
  - `domain`: إضافة النطاق إلى قائمة سماح للمستخدم، فيُسمح بجلبه لاحقًا دون سؤال.
- `agent.tasks.denyConsent` يرفض الطلب؛ تستأنف المهمة ويُبلَّغ النموذج أن
  الصفحة غير متاحة، فيكمل بدونها أو ينهي بخلاصة صريحة.
- طلب الموافقة يعيش 10 دقائق ثم ينتهي ولا يمكن اعتماده.
- `agent.tasks.listConsents` يعرض المعلقة والنطاقات المعتمدة والمرفوضة،
  و`agent.tasks.revokeConsent` يسحب نطاقًا من قائمة السماح.

التخزين خلف واجهة `ConsentStore`؛ التنفيذ الحالي في الذاكرة، والمستقبل
D1 (نفس نمط ملاحظة قاطع الدائرة "Future: persist openedAt in D1").
المهام خلف واجهة `TaskStore` بالنمط نفسه.

## الأدوات (`server/agent/tools.ts`)

| الأداة | موافقة | الوظيفة |
|-------|--------|---------|
| `web_search` | لا | يبحث في الويب. يعيد استخدام مسار البحث الحالي: مزود البحث المفتوح عند ضبط `FLSKO_RESEARCH_PROVIDER_URL`، وإلا واجهة ويكيبيديا العربية (نفس سلوك `callOpenResearch` في `flsko-ai.ts`). |
| `web_fetch` | **نعم** | يجلب صفحة عامة ويعيد نصًا مقروءًا. |

### ضمانات `web_fetch` ضد SSRF

- بروتوكولات `http`/`https` فقط؛ روابط تحمل بيانات دخول مرفوضة.
- يُحظر `localhost` و`.local` و`.internal` و`.intranet` و`.lan` و`.home.arpa`.
- تُحظر عناوين IP الخاصة والحلقية والرابط-المحلي والمحجوزة (IPv4 وIPv6)،
  بما فيها الأشكال المموّهة: عدد صحيح واحد (`2130706433`)، سداسي عشري
  (`0x7f000001`)، وثماني (`0177.0.0.1`)، وIPv4 المضمّن في IPv6.
- يُحلّ النطاق قبل الجلب (DNS-over-HTTPS عبر Cloudflare افتراضيًا،
  أو محلّل يُحقن) ويُرفض إن حلّ إلى عنوان خاص — حماية من إعادة ربط DNS.
  عند تعذر التحقق يُرفض الجلب احترازيًا (fail-closed).
- كل هدف إعادة توجيه يُعاد التحقق منه قبل جلبه؛ 3 عمليات كحد أقصى.
- مهلة 10 ثوانٍ، وسقف جسم 200KB، ولا تُرسل أبدًا رؤوس مصادقة أو كوكيز.
- يُجرَّد HTML من السكربتات والأنماط والوسوم ويُفك ترميز الكيانات،
  ويُقتطع النص إلى 8000 حرف.

## إجراءات tRPC (`server/routers.ts` — داخل `agent`)

كلها `protectedProcedure` مع `assertRateLimit` مثل `agent.chat`، ولا يغيّر
أي منها سلوك إجراء قائم:

| الإجراء | الوظيفة |
|--------|---------|
| `agent.tasks.run` | يبدأ مهمة من رسالة، يرجع `{ taskId, status }`. |
| `agent.tasks.get` | حالة المهمة وخطواتها وطلب الموافقة المعلق (بدون رسائل النموذج الداخلية). |
| `agent.tasks.approveConsent` | موافقة `once` أو `domain` على طلب، ثم تستأنف المهمة. |
| `agent.tasks.denyConsent` | رفض الطلب، ثم تكمل المهمة دون الصفحة. |
| `agent.tasks.cancel` | إلغاء مهمة جارية أو متوقفة. |
| `agent.tasks.listConsents` | المعلقة والنطاقات المعتمدة والمرفوضة. |
| `agent.tasks.revokeConsent` | سحب نطاق من قائمة السماح. |

## الاختبارات

- `tests/agent.consent.test.ts` — الرفض الافتراضي، مرة واحدة، النطاق، السحب، الرفض، الانتهاء بعد 10 دقائق، عزل المستخدمين.
- `tests/agent.tools.test.ts` — حراس SSRF (عناوين خاصة، مخططات، ترميز عددي، إعادة توجيه خبيثة، جسم ضخم، DNS خاص)، بوابة الموافقة، البحث عبر ويكيبيديا والمزود المكوّن، تحقق zod.
- `tests/agent.runner.test.ts` — بحث ثم خلاصة، توقف على غياب الموافقة واستئناف بعدها، مسار الرفض، حد الخطوات، إصلاح الرد غير الصالح، أداة مجهولة، مهلة التخطيط، الإلغاء، بدء خلفي.

## ربط Worker الإنتاج — خطوة لاحقة

الإنتاج هو Cloudflare Worker (`cloudflare/worker.ts`) وليس حزمة الخادم،
لذا تحتاج هذه الخطوات قبل أن تصل الميزة إلى `flsko-api.flsko.workers.dev`:

1. **نقل الوحدات:** `server/agent/` قابلة للنقل كما هي — تستخدم `fetch`
   و`zod` فقط، بلا أي استيراد `node:` — ضعها تحت `cloudflare/agent/`
   أو استوردها من `server/agent/` في بناء الـ Worker.
2. **جداول D1** (استبدال تنفيذي الذاكرة):
   ```sql
   CREATE TABLE IF NOT EXISTS agent_tasks (
     id TEXT PRIMARY KEY, user_id TEXT NOT NULL, task TEXT NOT NULL,
     mode TEXT NOT NULL DEFAULT 'natural', status TEXT NOT NULL,
     steps TEXT NOT NULL DEFAULT '[]', result TEXT, error TEXT,
     pending_consent_id TEXT, pending_tool TEXT,
     messages TEXT NOT NULL DEFAULT '[]',
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
   );
   CREATE TABLE IF NOT EXISTS agent_consents (
     id TEXT PRIMARY KEY, user_id TEXT NOT NULL, task_id TEXT NOT NULL,
     url TEXT NOT NULL, host TEXT NOT NULL, scope TEXT,
     status TEXT NOT NULL, created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL, decided_at INTEGER
   );
   CREATE TABLE IF NOT EXISTS agent_domain_grants (
     user_id TEXT NOT NULL, host TEXT NOT NULL,
     created_at INTEGER NOT NULL, PRIMARY KEY (user_id, host)
   );
   ```
   ونفّذ `ConsentStore` و`TaskStore` فوق `env.DB` بهذه الجداول.
3. **مسارات tRPC في `worker.ts`:** أضف فروعًا بجوار `agent.chat`
   للمسارات `agent.tasks.run` و`agent.tasks.get` و`agent.tasks.approveConsent`
   و`agent.tasks.denyConsent` و`agent.tasks.cancel` و`agent.tasks.listConsents`
   و`agent.tasks.revokeConsent`، بنفس التحقق من الجلسة وحدود المعدل.
   مرّر `env.FLSKO_RESEARCH_PROVIDER_URL` و`env.FLSKO_RESEARCH_PROVIDER_KEY`
   إلى سياق الأدوات.
4. **التنفيذ التدريجي:** لا يستطيع الـ Worker الاحتفاظ بحلقة 120 ثانية
   متزامنة داخل طلب واحد. نفّذ الحلقة خطوة بخطوة: كل استدعاء
   `agent.tasks.get` يقدّم خطوة واحدة كحد أقصى (أو استخدم
   Cloudflare Workflows/Queues لتشغيل الحلقة في الخلفية)، ويبقى العميل
   يستطلع الحالة حتى `done` أو `failed` أو `needs_consent`.
5. **إعادة النشر:** بعد النقل أعد نشر الـ Worker من مشروع Cloudflare
   (`pnpm deploy:worker`)؛ دفع الكود إلى GitHub وحده لا يغيّر الإنتاج.
6. **العميل:** شاشة مهمة تعرض الخطوات، وبطاقة موافقة عند `needs_consent`
   (مرة واحدة / النطاق / رفض)، واستطلاع `get` حتى الاكتمال.
