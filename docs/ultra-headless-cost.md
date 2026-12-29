# Ultra headless DeepSeek and GLM cost analysis

Checked 29 December 2026. Review only. This is not a production price change.

## Models the workers actually call

| Hosted name | Default model id | Override | Worker max tokens |
| --- | --- | --- | --- |
| CloudDeepSeek | `@cf/deepseek-ai/deepseek-v4.1-flash-1214` | `HEADLESS_AI_MODEL` | `HEADLESS_AI_MAX_TOKENS`, default and ceiling **48,000** (floor 1,024) |
| CloudGLM | `@cf/zai-org/glm-5.3` | `HEADLESS_AI_GLM_MODEL` | same shared max |

Prompt input is also capped at `HEADLESS_AI_PROMPT_CHAR_CAP`, default **60,000** characters. The worker sends `max_tokens` on `env.AI.run`. It does not set a separate reasoning budget.

Sources for model ids and limits: `v1/headless.js`.

## Published API prices

These workers call Cloudflare Workers AI, not the vendors' own public APIs. Prices below are the Workers AI list prices.

| Model | Input / 1M tokens | Cached input / 1M | Output / 1M tokens |
| --- | --- | --- | --- |
| `@cf/deepseek-ai/deepseek-v4.1-flash-1214` | $0.30 | $0.006 | $1.20 |
| `@cf/zai-org/glm-5.3` | $1.40 | $0.26 | $4.40 |
| `@cf/zai-org/glm-5.3-flash` (optional GLM override) | $0.15 | $0.03 | $0.50 |

Sources, checked 29 December 2026:

- https://developers.cloudflare.com/workers-ai/platform/pricing/
- https://developers.cloudflare.com/workers-ai/models/deepseek-v4.1-flash-1214/
- https://developers.cloudflare.com/workers-ai/models/glm-5.3/

The cost logger uses the uncached input and output prices unless the matching `HEADLESS_AI_PRICE_*` env vars are set. Cached-input discounts are ignored, which overstates cost when a cache hit occurs.

## Assumptions

- Typical task: **2,000 input tokens** and **800 output tokens**. This is a planning estimate, not a measured production average.
- Worst-case task: **60,000 input tokens** (one token per character at the prompt cap, plus a short system prompt rounded into that ceiling) and **48,000 output tokens** (`max_tokens`).
- Worst-case monthly cost assumes every counted credit is a worst-case GLM-5.3 task, because GLM is the more expensive default model.
- No Stage 2b 1x/2x credit-weight plan was found in this repo, GitHub issues, or the searched docs. Default weights are **1 credit per DeepSeek task and 1 credit per GLM task**. `HEADLESS_AI_WEIGHT_DEEPSEEK`, `HEADLESS_AI_WEIGHT_GLM`, or `HEADLESS_AI_CREDIT_WEIGHTS` can change that.
- Calendar month is **UTC**.
- `HEADLESS_AI_MONTHLY_TASK_CAP` default **100** is a placeholder pending Mike's decision. It is the existing Stage 2a default.
- Ultra list price used only for comparison: **$18/month**.
- Reasoning tokens may be billed as output. If the provider reports them inside `completion_tokens`, they are included. If they are reported only as `reasoning_tokens`, the current logger does not add them, and real cost can be higher than the estimate.
- Workers AI free 10,000 Neurons/day is ignored. These models require Workers Paid or prepaid AI Gateway credits.

## Cost per task

| Model | Typical task | Worst-case task |
| --- | --- | --- |
| DeepSeek V4.1 Flash 1214 | 2000/1e6*0.30 + 800/1e6*1.20 = **$0.00156** | 60000/1e6*0.30 + 48000/1e6*1.20 = **$0.0756** |
| GLM-5.3 | 2000/1e6*1.40 + 800/1e6*4.40 = **$0.00632** | 60000/1e6*1.40 + 48000/1e6*4.40 = **$0.2952** |
| GLM-5.3 Flash (override only) | 2000/1e6*0.15 + 800/1e6*0.50 = **$0.00070** | 60000/1e6*0.15 + 48000/1e6*0.50 = **$0.0330** |

## Worst-case monthly cost per Ultra license

All figures assume every task is a worst-case GLM-5.3 run.

| Monthly cap | Worst-case GLM cost | Worst-case DeepSeek cost | Typical 50/50 mix |
| --- | --- | --- | --- |
| 100 | 100 * $0.2952 = **$29.52** | 100 * $0.0756 = **$7.56** | about **$0.39** |
| 300 | 300 * $0.2952 = **$88.56** | 300 * $0.0756 = **$22.68** | about **$1.18** |
| 1000 | 1000 * $0.2952 = **$295.20** | 1000 * $0.0756 = **$75.60** | about **$3.94** |

## Recommendation

Keep the placeholder cap at **100 credits per UTC month** until Mike sets the real number. Do not raise it to 300 or 1000 before that decision: 100 worst-case GLM tasks already exceed the $18 Ultra price, and 1000 worst-case GLM tasks is about $295 per license.

If Mike wants GLM to consume the cap faster than DeepSeek, set `HEADLESS_AI_WEIGHT_GLM=2` after he confirms that weight. That setting is available now and is not the default, because no Stage 2b plan in the repo specified 1x/2x weights.

Leave `HEADLESS_AI_ULTRA_ENABLED` off until the cap is confirmed and this branch is reviewed. The owner allowlist `HEADLESS_AI_ALLOWED_LICENSES` continues to work with the flag off.
