/**
 * Shows a `cache expired (x min)` indicator above the chat bar when the
 * prompt cache is likely expired, and prompts for confirmation before sending.
 */
import { calculateCost } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const POLL_INTERVAL_MS = 15_000;
const MIN_CONTEXT_PERCENT = 25;
const WIDGET_KEY = "cache-expiry";
const NEW_SESSION_CMD = "cache-expiry-new-session";

function getCacheTtlMs(ctx: ExtensionContext): number {
  const retention = process.env.PI_CACHE_RETENTION === "long" ? "long" : "short";
  const seconds = ctx.model?.promptCache?.[retention];
  return seconds !== undefined ? seconds * 1000 : DEFAULT_CACHE_TTL_MS;
}

function getLastCacheTimestamp(entries: readonly SessionEntry[]): number | undefined {
  let lastTimestamp: number | undefined;
  for (const entry of entries) {
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      lastTimestamp = undefined;
      continue;
    }
    if (entry.type === "usage" && entry.kind === "cache_warm") {
      const promptTokens = entry.usage.input + entry.usage.cacheRead + entry.usage.cacheWrite;
      if (promptTokens > 0) {
        const ts = Date.parse(entry.timestamp);
        if (Number.isFinite(ts)) lastTimestamp = ts;
      }
      continue;
    }
    if (entry.type === "message" && entry.message.role === "assistant") {
      const usage = entry.message.usage;
      const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
      if (promptTokens > 0) {
        lastTimestamp = entry.message.timestamp;
      }
    }
  }
  return lastTimestamp;
}

function formatTokens(count: number): string {
  if (count < 1_000) return count.toString();
  if (count < 10_000) return `${(count / 1_000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

function formatCost(cost: number): string {
  return `$${cost.toFixed(cost >= 0.01 ? 2 : 3)}`;
}

function estimateRebillCost(ctx: ExtensionContext): { tokens: number; cost: number } | undefined {
  const model = ctx.model;
  const tokens = ctx.getContextUsage()?.tokens;
  if (!model || !tokens || tokens <= 0) return undefined;
  const useCacheWrite = model.cost.cacheWrite > 0;
  const usage = {
    input: useCacheWrite ? 0 : tokens,
    output: 0,
    cacheRead: 0,
    cacheWrite: useCacheWrite ? tokens : 0,
    totalTokens: tokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const { total } = calculateCost(model, usage);
  return { tokens, cost: total };
}

function getExpiredMinutes(ctx: ExtensionContext): number | undefined {
  const percent = ctx.getContextUsage()?.percent;
  if (percent == null || percent <= MIN_CONTEXT_PERCENT) return undefined;
  const lastTimestamp = getLastCacheTimestamp(ctx.sessionManager.getBranch());
  if (lastTimestamp === undefined) return undefined;
  const idleMs = Date.now() - lastTimestamp;
  if (idleMs < getCacheTtlMs(ctx)) return undefined;
  return Math.floor(idleMs / 60_000);
}

export default function (pi: ExtensionAPI) {
  let latestCtx: ExtensionContext | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pendingEditorText: string | undefined;

  pi.registerCommand(NEW_SESSION_CMD, {
    description: "Start a new session while preserving the pending prompt",
    handler: async (_args, ctx) => {
      const text = pendingEditorText;
      pendingEditorText = undefined;
      const result = await ctx.newSession({
        withSession: async (nextCtx) => {
          if (text !== undefined) nextCtx.ui.setEditorText(text);
        },
      });
      if (result.cancelled && text !== undefined) {
        ctx.ui.setEditorText(text);
      }
    },
  });

  const stopTimer = () => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const updateWidget = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
    if (!ctx.isIdle()) {
      ctx.ui.setWidget(WIDGET_KEY, undefined);
      return;
    }
    const minutes = getExpiredMinutes(ctx);
    if (minutes === undefined) {
      ctx.ui.setWidget(WIDGET_KEY, undefined);
      return;
    }
    ctx.ui.setWidget(WIDGET_KEY, [ctx.ui.theme.fg("warning", `cache expired (${minutes} min)`)]);
  };

  const startTimer = (ctx: ExtensionContext) => {
    latestCtx = ctx;
    updateWidget(ctx);
    if (!ctx.hasUI) return;
    stopTimer();
    timer = setInterval(() => {
      if (latestCtx) updateWidget(latestCtx);
    }, POLL_INTERVAL_MS);
    timer.unref?.();
  };

  pi.on("session_start", (_event, ctx) => startTimer(ctx));
  pi.on("session_tree", (_event, ctx) => startTimer(ctx));
  pi.on("session_compact", (_event, ctx) => startTimer(ctx));
  pi.on("model_select", (_event, ctx) => startTimer(ctx));
  pi.on("agent_start", (_event, ctx) => {
    latestCtx = ctx;
    if (ctx.hasUI) ctx.ui.setWidget(WIDGET_KEY, undefined);
  });
  pi.on("agent_settled", (_event, ctx) => startTimer(ctx));
  pi.on("message_end", (_event, ctx) => {
    latestCtx = ctx;
    updateWidget(ctx);
  });
  pi.on("session_shutdown", () => {
    stopTimer();
    latestCtx = undefined;
  });

  pi.on("input", async (event, ctx) => {
    if (!ctx.hasUI || event.source !== "interactive" || event.streamingBehavior) {
      return { action: "continue" };
    }
    const minutes = getExpiredMinutes(ctx);
    if (minutes === undefined) {
      return { action: "continue" };
    }
    const estimate = estimateRebillCost(ctx);
    const estimateText =
      estimate && estimate.cost > 0
        ? ` · est. re-bill ~${formatCost(estimate.cost)} (${formatTokens(estimate.tokens)} tokens)`
        : "";
    const choice = await ctx.ui.select(
      `Prompt cache likely expired (${minutes} min${estimateText})`,
      ["Send anyway", "Start new session", "Cancel"],
      { blockedKind: "permission" },
    );
    if (choice === "Send anyway") {
      ctx.ui.setWidget(WIDGET_KEY, undefined);
      return { action: "continue" };
    }
    if (choice === "Start new session") {
      pendingEditorText = event.text;
      queueMicrotask(() => {
        pi.sendUserMessage(`/${NEW_SESSION_CMD}`, { expandPromptTemplates: true });
      });
      return { action: "handled" };
    }
    ctx.ui.setEditorText(event.text);
    return { action: "handled" };
  });
}
