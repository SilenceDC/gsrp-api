import { DurableObject } from "cloudflare:workers";
import { ErlcLiveService, SlidingWindowLimiter, liveResultToResponse, rateLimitedResponse } from "./erlc-live";

export interface ErlcLiveFeedEnv { ERLC_SERVER_KEY?: string; ERLC_FEED_TUNING?: string }

const TUNABLE = ["timeoutMs", "maxAttempts", "baseBackoffMs", "maxBackoffMs", "freshMs", "staleMaxMs", "maxRetryAfterMs", "inlineRetryMaxMs", "deadlineMs", "maxCooldownMs"] as const;

/** Optional JSON of numeric overrides (for staging and automated tests). Unknown keys are ignored. */
function parseTuning(raw: string | undefined): Partial<Record<(typeof TUNABLE)[number], number>> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Partial<Record<(typeof TUNABLE)[number], number>> = {};
    for (const key of TUNABLE) if (typeof parsed[key] === "number" && Number.isFinite(parsed[key])) out[key] = parsed[key] as number;
    return out;
  } catch { return {}; }
}

/**
 * One global instance ("global") serves every CAD tab. Because there is exactly one Durable Object,
 * the cache, the single in-flight upstream request, the Retry-After block and the per-user limiter
 * are shared across all Worker isolates and colos, unlike per-isolate memory or the Cache API
 * (which does not operate on workers.dev hostnames).
 */
export class ErlcLiveFeed extends DurableObject<ErlcLiveFeedEnv> {
  private service: ErlcLiveService;
  private limiter = new SlidingWindowLimiter(60, 60_000);

  constructor(ctx: DurableObjectState, env: ErlcLiveFeedEnv) {
    super(ctx, env);
    this.service = new ErlcLiveService({
      getKey: () => this.env.ERLC_SERVER_KEY,
      ...parseTuning(env.ERLC_FEED_TUNING),
      store: {
        load: async () => (await ctx.storage.get("feed-state")) as { blockedUntil: number; cooldownUntil: number } | undefined,
        save: async (state) => { await ctx.storage.put("feed-state", state); }
      }
    });
  }

  async fetch(request: Request): Promise<Response> {
    const user = request.headers.get("x-gsrp-user");
    if (!user) return Response.json({ ok: false, error: "Authenticated CAD context required." }, { status: 401 });
    const limit = this.limiter.check(user);
    if (!limit.allowed) {
      console.log(JSON.stringify({ event: "erlc_client_rate_limited", user, retryAfterMs: limit.retryAfterMs }));
      return rateLimitedResponse(limit.retryAfterMs);
    }
    return liveResultToResponse(await this.service.get());
  }
}
