# Ultra headless DeepSeek and GLM cost analysis

Checked 29 December 2026. Review only. This is not a production price change.

## Models the workers actually call

| Hosted name | Default model id | Override | Owner max tokens | Ultra max tokens |
| --- | --- | --- | --- | --- |
| CloudDeepSeek | `@cf/deepseek-ai/deepseek-v4.1-flash-1214` | `HEADLESS_AI_MODEL` | `HEADLESS_AI_MAX_TOKENS`, default and ceiling **48,000** | `HEADLESS_AI_ULTRA_MAX_TOKENS`, default **8,000** |
| CloudGLM | `@cf/zai-org/glm-5.3` | `HEADLESS_AI_GLM_MODEL` | same owner max | same Ultra max |

Prompt input is also capped at `HEADLESS_AI_PROMPT_CHAR_CAP`, default **60,000** characters. Ultra-path runs use the 8,000 output guard. Owner-allowlist runs keep the global max.

GLM bills reasoning tokens. A live Ultra run that answered only `OK` used **261 output tokens**. The cost logger adds `reasoning_tokens` when the provider reports them separately and they are larger than `completion_tokens`.

Sources for model ids and limits: `v1/headless.js`.

## Published API prices

These workers call Cloudflare Workers AI. Prices below are the Workers AI list prices.

| Model | Input / 1M tokens | Output / 1M tokens |
| --- | --- | --- |
| DeepSeek V4.1 Flash | $0.30 | $1.20 |
| GLM-5.3 | $1.40 | $4.40 |

Source: https://developers.cloudflare.com/workers-ai/platform/pricing/ (checked 29 December 2026).

## Live config precedence

Flag, cap, and weights are read on every run:

1. KV `headless-ai:ultra-enabled`, `headless-ai:monthly-cap`, `headless-ai:credit-weights`
2. Env `HEADLESS_AI_ULTRA_ENABLED`, `HEADLESS_AI_MONTHLY_TASK_CAP`, `HEADLESS_AI_WEIGHT_*` / `HEADLESS_AI_CREDIT_WEIGHTS`
3. Defaults: flag off, cap 100, DeepSeek 1, GLM 2

A Worker deploy is not required to change those KV values. During a deploy, an old isolate can still serve the previous env for a short time. That is the likely cause of the live cap overrun 38 seconds after a cap deploy and the extra call 16 seconds after a flag-off deploy. The D1 claim itself uses `credits_used + ? <= cap` for the cap value that isolate read.

## Plan source of truth

Ultra headless access is granted only when the KV license record has `status=active`, `plan_status=active`, and `paid_tier=ultra`. `past_due` does not keep access. Queueing DeepSeek or GLM is refused before a task is created:

- Premium, Free, revoked, expired, or refunded: HTTP 403, `headless_ai_requires_ultra`, `DeepSeek and GLM are included with FleetlyBots Ultra.`
- Ultra with `plan_status=past_due`: HTTP 403, `headless_ai_payment_past_due`, `Your FleetlyBots Ultra payment is past due, so DeepSeek and GLM are paused until it's updated.`
- Flag off, or the worker or AI binding missing: HTTP 503, `headless_ai_unavailable`, `temporarily unavailable`
- Monthly cap already reached: HTTP 429, `Monthly DeepSeek/GLM limit reached for this license`

The same check runs again at task execution time. A task queued while Ultra is then blocked if the license is later revoked, expired, refunded, or past due, or if the flag turns off or the worker disappears. The blocked status and message are visible on tasks get and list. No model call and no credit is charged. D1 `licenses.plan_tier` is a sync cache and does not grant Ultra by itself.

Admin grant:

1. Update KV `license:<KEY>` with `plan_status=active`, `paid_tier=ultra`, `plan=ultra`, and `plan_tier=ultra`.
2. The next owner request syncs D1.
3. Turn on KV `headless-ai:ultra-enabled` after the monthly cap is confirmed.

A client cannot grant Ultra. Tool arguments and request bodies do not select the plan.

## Assumptions

- Typical task: **2,000 input tokens** and **800 output tokens**.
- Worst-case Ultra task: **60,000 input tokens** and **8,000 output tokens**.
- Worst-case monthly cost uses the more expensive allowed mix under that cap and those weights.
- Calendar month is **UTC**.
- Cap default **100** remains a placeholder pending Mike's decision.
- Default weights are now **DeepSeek 1, GLM 2**.

## Cost per task

| Model | Typical task | Worst-case Ultra task |
| --- | --- | --- |
| DeepSeek V4.1 Flash | 2000/1e6*0.30 + 800/1e6*1.20 = **$0.00156** | 60000/1e6*0.30 + 8000/1e6*1.20 = **$0.0276** |
| GLM-5.3 | 2000/1e6*1.40 + 800/1e6*4.40 = **$0.00632** | 60000/1e6*1.40 + 8000/1e6*4.40 = **$0.1192** |

## Worst-case monthly cost per Ultra user

| Configuration | Worst-case monthly cost | Typical-cost row |
| --- | --- | --- |
| Cap 100, weights 1/1 | 100 GLM tasks * $0.1192 = **$11.92** | 50 DeepSeek + 50 GLM typical = **$0.39** |
| Cap 100, weights 1/2 | 50 GLM tasks * $0.1192 = **$5.96** | 50 DeepSeek + 25 GLM typical = **$0.24** |
| Cap 50, weights 1/2 | 25 GLM tasks * $0.1192 = **$2.98** | 25 DeepSeek + 12 GLM typical = **$0.11** |

## Recommendation

Use default weights **DeepSeek 1, GLM 2**. Keep the placeholder cap at **100** until Mike sets the real number. Cap 50 at weights 1/2 keeps worst-case GLM cost under the $18 Ultra price. Leave `headless-ai:ultra-enabled` off until that cap is confirmed.
