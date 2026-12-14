/**
 * Custom footer that mirrors Pi's built-in footer and adds right-aligned
 * GitHub Copilot quota usage on Line 1: `(15k / 20k) 75%`.
 */
import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ReadonlyFooterDataProvider,
  SessionEntry,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const POLL_INTERVAL_MS = 60_000;
const TURN_REFRESH_DELAY_MS = 3_000;
const FETCH_TIMEOUT_MS = 10_000;
const COPILOT_PROVIDERS = ["github-copilot", "github-copilot-enterprise"] as const;

type QuotaInfo = {
  entitlement: number;
  used: number;
  percentUsed: number;
  unlimited: boolean;
};

type UsageLike = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: { total: number };
};

type AuthCredential = {
  type?: string;
  refresh?: string;
  enterpriseUrl?: string;
};

function sanitizeStatusText(text: string): string {
  return text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim();
}

function formatTokens(count: number): string {
  if (count < 1_000) return count.toString();
  if (count < 10_000) return `${(count / 1_000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1_000_000)}M`;
}

function formatCwdForFooter(cwd: string, home: string | undefined): string {
  if (!home) return cwd;
  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(home);
  const relativeToHome = relative(resolvedHome, resolvedCwd);
  if (
    relativeToHome === "" ||
    (relativeToHome !== ".." && !relativeToHome.startsWith(`..${sep}`) && !isAbsolute(relativeToHome))
  ) {
    return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
  }
  return cwd;
}

function firstNum(raw: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function parseSnapshot(raw: unknown): QuotaInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const rawEntitlement = firstNum(obj, "entitlement", "entitlement_requests", "entitlementRequests");
  const unlimited = obj.unlimited === true || rawEntitlement === -1;
  const entitlement = rawEntitlement !== undefined && rawEntitlement >= 0 ? rawEntitlement : 0;
  const reportedCreditsUsed = firstNum(obj, "credits_used");
  const reportedUsedRequests = firstNum(obj, "used_requests", "usedRequests");
  const reportedRemaining = firstNum(
    obj,
    "quota_remaining",
    "remaining",
    "remaining_requests",
    "remainingRequests",
  );
  const reportedPercent = firstNum(
    obj,
    "percent_remaining",
    "remaining_percentage",
    "remainingPercentage",
  );
  const remaining =
    reportedRemaining ??
    (reportedUsedRequests !== undefined
      ? Math.max(0, entitlement - reportedUsedRequests)
      : reportedPercent !== undefined
        ? (entitlement * reportedPercent) / 100
        : 0);
  const percentRemaining = Math.min(
    100,
    Math.max(0, reportedPercent ?? (entitlement > 0 ? (remaining / entitlement) * 100 : 100)),
  );
  const used =
    reportedCreditsUsed ??
    (reportedRemaining !== undefined
      ? Math.max(0, entitlement - reportedRemaining)
      : (reportedUsedRequests ?? Math.max(0, entitlement - remaining)));

  return {
    entitlement,
    used,
    percentUsed: 100 - percentRemaining,
    unlimited,
  };
}

function apiBase(enterpriseUrl: string | undefined): string {
  if (!enterpriseUrl) return "https://api.github.com";
  return `https://api.${enterpriseUrl.replace(/^https?:\/\//, "").replace(/\/+$/, "")}`;
}

async function readCopilotAuth(): Promise<{ token: string; enterpriseUrl?: string } | undefined> {
  try {
    const raw = await readFile(join(getAgentDir(), "auth.json"), "utf8");
    const parsed = JSON.parse(raw) as Record<string, AuthCredential | undefined>;
    for (const provider of COPILOT_PROVIDERS) {
      const cred = parsed[provider];
      if (cred?.type === "oauth" && typeof cred.refresh === "string" && cred.refresh.length > 0) {
        return { token: cred.refresh, enterpriseUrl: cred.enterpriseUrl };
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function fetchCopilotQuota(signal?: AbortSignal): Promise<QuotaInfo | undefined> {
  const auth = await readCopilotAuth();
  if (!auth) return undefined;

  const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  try {
    const response = await fetch(`${apiBase(auth.enterpriseUrl)}/copilot_internal/user`, {
      signal: combinedSignal,
      headers: {
        Accept: "application/json",
        Authorization: `token ${auth.token}`,
        "User-Agent": "GitHubCopilotChat/0.26.7",
        "Editor-Version": "vscode/1.96.2",
        "Editor-Plugin-Version": "copilot-chat/0.26.7",
        "X-GitHub-Api-Version": "2025-04-01",
      },
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as {
      quota_snapshots?: { premium_interactions?: unknown; chat?: unknown };
    };
    const premium = parseSnapshot(body.quota_snapshots?.premium_interactions);
    const chat = parseSnapshot(body.quota_snapshots?.chat);
    const hasPremiumQuota = premium?.unlimited || (premium?.entitlement ?? 0) > 0;
    if (hasPremiumQuota) return premium;
    if (chat && (chat.unlimited || chat.entitlement > 0)) return chat;
    return premium;
  } catch {
    return undefined;
  }
}

function formatQuotaText(quota: QuotaInfo | undefined, theme: Theme): string {
  if (!quota || quota.unlimited || quota.entitlement <= 0) return "";
  const formatCount = (value: number) =>
    quota.entitlement >= 1_000 ? `${Math.round(value / 1_000)}k` : `${Math.round(value)}`;
  const percent = Math.round(quota.percentUsed);
  const text = `(${formatCount(quota.used)} / ${formatCount(quota.entitlement)}) ${percent}%`;
  if (quota.percentUsed > 90) return theme.fg("error", text);
  if (quota.percentUsed > 75) return theme.fg("warning", text);
  return theme.fg("dim", text);
}

function computeSessionStats(entries: readonly SessionEntry[]) {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let cost = 0;
  let latestCacheHitRate: number | undefined;

  const addUsage = (usage: UsageLike) => {
    input += usage.input;
    output += usage.output;
    cacheRead += usage.cacheRead;
    cacheWrite += usage.cacheWrite;
    cost += usage.cost.total;
  };

  for (const entry of entries) {
    if (entry.type === "usage") {
      addUsage(entry.usage);
    } else if (entry.type === "message" && entry.message.role === "assistant") {
      addUsage(entry.message.usage);
      const latestPromptTokens =
        entry.message.usage.input + entry.message.usage.cacheRead + entry.message.usage.cacheWrite;
      latestCacheHitRate =
        latestPromptTokens > 0 ? (entry.message.usage.cacheRead / latestPromptTokens) * 100 : undefined;
    } else if (entry.type === "message" && entry.message.role === "toolResult") {
      const toolUsage = (entry.message as { usage?: UsageLike }).usage;
      if (toolUsage) addUsage(toolUsage);
    } else if (entry.type === "branch_summary" || entry.type === "compaction") {
      const summaryUsage = (entry as { usage?: UsageLike }).usage;
      if (summaryUsage) addUsage(summaryUsage);
    }
  }

  return { input, output, cacheRead, cacheWrite, cost, latestCacheHitRate };
}

export default function (pi: ExtensionAPI) {
  let latestCtx: ExtensionContext | undefined;
  let quota: QuotaInfo | undefined;
  let requestRender: (() => void) | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let turnRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let fetchAbort: AbortController | undefined;
  let fetchInFlight = false;

  const stopTimers = () => {
    if (pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
    if (turnRefreshTimer !== undefined) {
      clearTimeout(turnRefreshTimer);
      turnRefreshTimer = undefined;
    }
    fetchAbort?.abort();
    fetchAbort = undefined;
    fetchInFlight = false;
  };

  const refreshQuota = async () => {
    if (fetchInFlight) return;
    fetchInFlight = true;
    const controller = new AbortController();
    fetchAbort = controller;
    try {
      const next = await fetchCopilotQuota(controller.signal);
      if (controller.signal.aborted) return;
      if (next) {
        const changed =
          quota?.used !== next.used ||
          quota?.entitlement !== next.entitlement ||
          quota?.percentUsed !== next.percentUsed ||
          quota?.unlimited !== next.unlimited;
        quota = next;
        if (changed) requestRender?.();
      }
    } finally {
      if (fetchAbort === controller) fetchAbort = undefined;
      fetchInFlight = false;
    }
  };

  const scheduleTurnRefresh = () => {
    if (turnRefreshTimer !== undefined) clearTimeout(turnRefreshTimer);
    turnRefreshTimer = setTimeout(() => {
      turnRefreshTimer = undefined;
      void refreshQuota();
    }, TURN_REFRESH_DELAY_MS);
    turnRefreshTimer.unref?.();
  };

  const installFooter = (ctx: ExtensionContext) => {
    latestCtx = ctx;
    if (ctx.mode !== "tui") return;

    stopTimers();
    void refreshQuota();
    pollTimer = setInterval(() => {
      void refreshQuota();
    }, POLL_INTERVAL_MS);
    pollTimer.unref?.();

    ctx.ui.setFooter((tui, theme, footerData: ReadonlyFooterDataProvider) => {
      requestRender = () => tui.requestRender();
      const unsubBranch = footerData.onBranchChange(() => tui.requestRender());

      return {
        dispose() {
          unsubBranch();
          requestRender = undefined;
        },
        invalidate() {},
        render(width: number): string[] {
          const activeCtx = latestCtx ?? ctx;
          const entries = activeCtx.sessionManager.getEntries();
          const usageTotals = computeSessionStats(entries);
          const contextUsage = activeCtx.getContextUsage();
          const model = activeCtx.model;

          // Line 1: cwd (branch) • sessionName [right-aligned quota]
          let pwd = formatCwdForFooter(
            activeCtx.sessionManager.getCwd(),
            process.env.HOME || process.env.USERPROFILE,
          );
          const branch = footerData.getGitBranch();
          if (branch) pwd = `${pwd} (${branch})`;
          const sessionName = activeCtx.sessionManager.getSessionName();
          if (sessionName) pwd = `${pwd} • ${sessionName}`;

          const quotaStr = formatQuotaText(quota, theme);
          let line1: string;
          if (!quotaStr) {
            line1 = truncateToWidth(theme.fg("dim", pwd), width, theme.fg("dim", "..."));
          } else {
            const quotaWidth = visibleWidth(quotaStr);
            const minGap = 2;
            if (quotaWidth >= width) {
              line1 = truncateToWidth(quotaStr, width);
            } else {
              const maxLeftWidth = width - quotaWidth - minGap;
              if (maxLeftWidth <= 0) {
                line1 = " ".repeat(Math.max(0, width - quotaWidth)) + quotaStr;
              } else {
                const leftText =
                  visibleWidth(pwd) > maxLeftWidth ? truncateToWidth(pwd, maxLeftWidth, "...") : pwd;
                const padding = " ".repeat(Math.max(minGap, width - visibleWidth(leftText) - quotaWidth));
                line1 = theme.fg("dim", leftText) + padding + quotaStr;
              }
            }
          }

          // Line 2: token/cost/context stats (left) and model/thinking (right)
          const statsParts: string[] = [];
          if (usageTotals.input) statsParts.push(`↑${formatTokens(usageTotals.input)}`);
          if (usageTotals.output) statsParts.push(`↓${formatTokens(usageTotals.output)}`);
          if (usageTotals.cacheRead) statsParts.push(`R${formatTokens(usageTotals.cacheRead)}`);
          if (usageTotals.cacheWrite) statsParts.push(`W${formatTokens(usageTotals.cacheWrite)}`);
          if (
            (usageTotals.cacheRead > 0 || usageTotals.cacheWrite > 0) &&
            usageTotals.latestCacheHitRate !== undefined
          ) {
            statsParts.push(`CH${usageTotals.latestCacheHitRate.toFixed(1)}%`);
          }

          const usingSubscription = model
            ? model.provider === "kimi-coding" || activeCtx.modelRegistry.isUsingOAuth(model)
            : false;
          if (usageTotals.cost || usingSubscription) {
            statsParts.push(`$${usageTotals.cost.toFixed(3)}${usingSubscription ? " (sub)" : ""}`);
          }

          const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0;
          const contextPercentValue = contextUsage?.percent ?? 0;
          const contextPercent =
            contextUsage?.percent !== null && contextUsage?.percent !== undefined
              ? contextPercentValue.toFixed(1)
              : "?";
          const autoCompactEnabled = pi.getSettings().compaction?.enabled ?? true;
          const autoIndicator = autoCompactEnabled ? " (auto)" : "";
          const contextPercentDisplay =
            contextPercent === "?"
              ? `?/${formatTokens(contextWindow)}${autoIndicator}`
              : `${contextPercent}%/${formatTokens(contextWindow)}${autoIndicator}`;
          const contextPercentStr =
            contextPercentValue > 90
              ? theme.fg("error", contextPercentDisplay)
              : contextPercentValue > 70
                ? theme.fg("warning", contextPercentDisplay)
                : contextPercentDisplay;
          statsParts.push(contextPercentStr);

          if (process.env.PI_EXPERIMENTAL === "1") {
            statsParts.push(`${theme.fg("dim", "•")} ${theme.bold(theme.fg("warning", "xp"))}`);
          }

          let statsLeft = statsParts.join(" ");
          let statsLeftWidth = visibleWidth(statsLeft);
          if (statsLeftWidth > width) {
            statsLeft = truncateToWidth(statsLeft, width, "...");
            statsLeftWidth = visibleWidth(statsLeft);
          }

          const minPadding = 2;
          const modelName = model?.id || "no-model";
          let rightSideWithoutProvider = modelName;
          if (model?.reasoning) {
            const thinkingLevel = activeCtx.thinkingLevel ?? pi.getThinkingLevel() ?? "off";
            rightSideWithoutProvider =
              thinkingLevel === "off"
                ? `${modelName} • thinking off`
                : `${modelName} • ${thinkingLevel}`;
          }

          let rightSide = rightSideWithoutProvider;
          if (footerData.getAvailableProviderCount() > 1 && model) {
            rightSide = `(${model.provider}) ${rightSideWithoutProvider}`;
            if (statsLeftWidth + minPadding + visibleWidth(rightSide) > width) {
              rightSide = rightSideWithoutProvider;
            }
          }

          const rightSideWidth = visibleWidth(rightSide);
          const totalNeeded = statsLeftWidth + minPadding + rightSideWidth;
          let statsLine: string;
          if (totalNeeded <= width) {
            const padding = " ".repeat(width - statsLeftWidth - rightSideWidth);
            statsLine = statsLeft + padding + rightSide;
          } else {
            const availableForRight = width - statsLeftWidth - minPadding;
            if (availableForRight > 0) {
              const truncatedRight = truncateToWidth(rightSide, availableForRight, "");
              const truncatedRightWidth = visibleWidth(truncatedRight);
              const padding = " ".repeat(Math.max(0, width - statsLeftWidth - truncatedRightWidth));
              statsLine = statsLeft + padding + truncatedRight;
            } else {
              statsLine = statsLeft;
            }
          }

          const dimStatsLeft = theme.fg("dim", statsLeft);
          const remainder = statsLine.slice(statsLeft.length);
          const dimRemainder = theme.fg("dim", remainder);
          const lines = [line1, dimStatsLeft + dimRemainder];

          // Line 3: extension statuses from ctx.ui.setStatus()
          const extensionStatuses = footerData.getExtensionStatuses();
          if (extensionStatuses.size > 0) {
            const statusLine = Array.from(extensionStatuses.entries())
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([, text]) => sanitizeStatusText(text))
              .join(" ");
            lines.push(truncateToWidth(statusLine, width, theme.fg("dim", "...")));
          }

          return lines;
        },
      };
    });
  };

  pi.on("session_start", (_event, ctx) => installFooter(ctx));
  pi.on("session_tree", (_event, ctx) => {
    latestCtx = ctx;
    requestRender?.();
  });
  pi.on("session_compact", (_event, ctx) => {
    latestCtx = ctx;
    requestRender?.();
  });
  pi.on("model_select", (_event, ctx) => {
    latestCtx = ctx;
    requestRender?.();
  });
  pi.on("message_end", (_event, ctx) => {
    latestCtx = ctx;
    requestRender?.();
  });
  pi.on("agent_settled", (_event, ctx) => {
    latestCtx = ctx;
    scheduleTurnRefresh();
  });
  pi.on("session_shutdown", () => {
    stopTimers();
    latestCtx = undefined;
    requestRender = undefined;
  });
}
