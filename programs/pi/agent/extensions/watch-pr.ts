/**
 * /watch-pr [numbers…]: watch the current branch's pull request (or the given PRs) for failing CI checks and
 * review comments, and prompt the agent to fix them. Also exposed to the agent
 * as the `watch_pr` tool.
 *
 * - Streams PR events via `gh event listen` when available, falling back to polling; only acts while the agent is idle.
 * - Failing CI logs are summarised by a cheap model before prompting.
 * - Stops after idleTimeoutMinutes (default 60) without activity (new failures/comments, pending checks, agent work).
 * - Pressing Escape cancels the watch (user messages pause it while the agent works).
 * - While watching, bash commands that would post PR comments/reviews are blocked.
 *
 * Config (optional): `~/.pi/agent/watch-pr.json`, overridden per key by
 * `<project>/.pi/watch-pr.json` when the project is trusted.
 *   {
 *     "summaryModel": "github-copilot/claude-haiku-5.5", // "provider/id", bare id, or substring; default "haiku"
 *     "intervalSeconds": 30,
 *     "idleTimeoutMinutes": 60, // stop watching after this long without activity
 *     "ignoreAuthors": ["some-bot[bot]"],
 *     "ignoreBodyPatterns": ["Terraform Plan:"] // regexes; matching comments are ignored
 *   }
 */

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { ExtensionAPI, ExtensionContext, Theme, ThemeBg } from "@earendil-works/pi-coding-agent";
import {
  CONFIG_DIR_NAME,
  convertToLlm,
  getAgentDir,
  getLanguageFromPath,
  getMarkdownTheme,
  highlightCode,
  isToolCallEventType,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  Editor,
  type EditorTheme,
  type Focusable,
  hyperlink,
  Key,
  Markdown,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

type WatchSettings = {
  summaryModel: string;
  intervalSeconds: number;
  idleTimeoutMinutes: number;
  ignoreAuthors: string[];
  ignoreBodyPatterns: string[];
};

type Check = { name: string; state: string; bucket: string; link: string; workflow?: string };

type Comment = { id: string; author: string; body: string; url: string; createdAt: string };

type Thread = {
  id: string;
  path?: string;
  line?: number;
  startLine?: number;
  diffSide?: "LEFT" | "RIGHT";
  diffHunk?: string;
  comments: Comment[];
};

type CopilotResolutionReason = "WONT_FIX" | "INVALID";

type TriageRecommendation = {
  text: string;
  action?: number;
};

type TriageRecommendationState =
  | { status: "loading" }
  | { status: "ready"; recommendation: TriageRecommendation }
  | { status: "error"; message: string };

type TriageOption<A extends string> = {
  action: A;
  label: string;
  hint?: string;
};

type TriageDecision<A extends string> =
  | { action: Exclude<A, "fix-with-steering"> }
  | { action: "fix-with-steering"; steering: string };

type CopilotAction = "fix" | "wont-fix" | "incorrect" | "fix-with-steering";
type CopilotDecision = TriageDecision<CopilotAction>;

const COPILOT_OPTIONS: ReadonlyArray<TriageOption<CopilotAction>> = [
  { action: "fix", label: "Fix" },
  { action: "wont-fix", label: "Won't fix", hint: "resolve in GitHub" },
  { action: "incorrect", label: "Incorrect", hint: "resolve in GitHub" },
  { action: "fix-with-steering", label: "Fix with steering" },
];

type TicsAction = "fix" | "ignore" | "fix-with-steering";
type TicsDecision = TriageDecision<TicsAction>;

const TICS_OPTIONS: ReadonlyArray<TriageOption<TicsAction>> = [
  { action: "fix", label: "Fix" },
  { action: "ignore", label: "Ignore", hint: "skip this failure" },
  { action: "fix-with-steering", label: "Fix with steering" },
];

const MAX_ISSUE_BODY_LINES = 22;
const MAX_DIFF_PREVIEW_LINES = 10;

type DiffLine = {
  kind: "add" | "del" | "ctx";
  oldLine?: number;
  newLine?: number;
  text: string;
};

function parseDiffHunk(diffHunk: string): DiffLine[] {
  const result: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const raw of diffHunk.replace(/\r\n/g, "\n").split("\n")) {
    const header = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (raw.startsWith("\\")) continue;
    if (raw.startsWith("+")) {
      result.push({ kind: "add", newLine: newLine++, text: raw.slice(1) });
    } else if (raw.startsWith("-")) {
      result.push({ kind: "del", oldLine: oldLine++, text: raw.slice(1) });
    } else if (raw.startsWith(" ")) {
      result.push({ kind: "ctx", oldLine: oldLine++, newLine: newLine++, text: raw.slice(1) });
    } else if (raw === "") {
      result.push({ kind: "ctx", oldLine: oldLine++, newLine: newLine++, text: "" });
    }
  }
  return result;
}

function isTargetDiffLine(line: DiffLine, thread: Thread): boolean {
  if (thread.line === undefined) return false;
  const start = thread.startLine ?? thread.line;
  const end = thread.line;
  if (thread.diffSide === "LEFT") {
    return line.kind !== "add" && line.oldLine !== undefined && line.oldLine >= start && line.oldLine <= end;
  }
  return line.kind !== "del" && line.newLine !== undefined && line.newLine >= start && line.newLine <= end;
}

function selectDiffWindow(lines: DiffLine[], thread: Thread): DiffLine[] {
  if (lines.length <= MAX_DIFF_PREVIEW_LINES) return lines;

  let firstTarget = -1;
  let lastTarget = -1;
  for (let i = 0; i < lines.length; i++) {
    if (isTargetDiffLine(lines[i]!, thread)) {
      if (firstTarget === -1) firstTarget = i;
      lastTarget = i;
    }
  }

  if (firstTarget === -1) return lines.slice(-MAX_DIFF_PREVIEW_LINES);

  const targetSpan = lastTarget - firstTarget + 1;
  if (targetSpan >= MAX_DIFF_PREVIEW_LINES) {
    return lines.slice(firstTarget, firstTarget + MAX_DIFF_PREVIEW_LINES);
  }

  const remaining = MAX_DIFF_PREVIEW_LINES - targetSpan;
  const after = Math.min(3, Math.floor(remaining / 2), lines.length - 1 - lastTarget);
  const before = remaining - after;
  const start = Math.max(0, firstTarget - before);
  const end = Math.min(lines.length, start + MAX_DIFF_PREVIEW_LINES);
  return lines.slice(Math.max(0, end - MAX_DIFF_PREVIEW_LINES), end);
}

function renderDiffPreview(thread: Thread, width: number, theme: Theme): string[] {
  if (!thread.diffHunk) return [];
  const parsed = parseDiffHunk(thread.diffHunk);
  if (parsed.length === 0) return [];

  const visible = selectDiffWindow(parsed, thread);
  const lang = thread.path ? getLanguageFromPath(thread.path) : undefined;
  const plainCode = visible.map((l) => l.text.replace(/\t/g, "  "));
  const highlighted = highlightCode(plainCode.join("\n"), lang);

  const displayNum = (l: DiffLine) => (l.kind === "del" ? l.oldLine : (l.newLine ?? l.oldLine));
  const numWidth = Math.max(2, ...visible.map((l) => String(displayNum(l) ?? "").length));
  const innerWidth = Math.max(1, width - 2);

  const lines: string[] = [];
  for (let i = 0; i < visible.length; i++) {
    const l = visible[i]!;
    const target = isTargetDiffLine(l, thread);
    const numStr = String(displayNum(l) ?? "").padStart(numWidth);
    const marker = target ? theme.fg("accent", "▸") : " ";
    const numStyled = target
      ? theme.fg("accent", numStr)
      : l.kind === "add"
        ? theme.fg("toolDiffAdded", numStr)
        : l.kind === "del"
          ? theme.fg("toolDiffRemoved", numStr)
          : theme.fg("dim", numStr);
    const sign =
      l.kind === "add"
        ? theme.fg("toolDiffAdded", "+")
        : l.kind === "del"
          ? theme.fg("toolDiffRemoved", "-")
          : " ";
    const code = highlighted[i] ?? plainCode[i]!;
    const raw = `${marker} ${numStyled} ${sign} ${code}`;
    const truncated = truncateToWidth(raw, innerWidth);
    const pad = " ".repeat(Math.max(0, innerWidth - visibleWidth(truncated)));
    const padded = `${truncated}${pad}`;

    const bg: ThemeBg | undefined =
      l.kind === "add" ? "toolSuccessBg" : l.kind === "del" ? "toolErrorBg" : target ? "selectedBg" : undefined;
    const styled = bg
      ? theme.bg(bg, padded.replaceAll("\x1b[0m", `\x1b[0m${theme.getBgAnsi(bg)}`))
      : padded;
    lines.push(` ${styled}`);
  }

  lines.push(` ${theme.fg("borderMuted", "─".repeat(innerWidth))}`);
  return lines;
}

function formatThreadLocation(thread: Thread): string {
  const path = thread.path ?? "(file)";
  if (thread.line === undefined) return path;
  if (thread.startLine !== undefined && thread.startLine !== thread.line) {
    return `${path}:${thread.startLine}-${thread.line}`;
  }
  return `${path}:${thread.line}`;
}

function isCopilotAuthor(author: string): boolean {
  return author.toLowerCase().includes("copilot");
}

function isCopilotThread(t: Thread): boolean {
  return t.comments.some((c) => isCopilotAuthor(c.author));
}

function buildCopilotRecommendationPrompt(w: Watch, thread: Thread): string {
  const location = formatThreadLocation(thread);
  const diffSection = thread.diffHunk
    ? `\n\nDiff hunk:\n\`\`\`diff\n${thread.diffHunk}\n\`\`\``
    : "";
  const commentsSection = thread.comments
    .map((c) => `@${c.author}:\n${c.body}`)
    .join("\n\n---\n\n");

  return [
    `GitHub Copilot left a review comment on PR #${w.number} (${w.title}) at ${location}.`,
    `Using our conversation context, give a brief recommendation on how to handle it.`,
    `Do not call any tools. Reply with plain text in exactly this format:`,
    `Action: <1, 2, or 3>`,
    `Recommendation: <1-2 concise sentences explaining why>`,
    ``,
    `Actions:`,
    `1 = Fix (valid issue worth fixing)`,
    `2 = Won't fix (technically true or stylistic, but intentional or not worth changing)`,
    `3 = Incorrect (Copilot misunderstood the code, context, or behavior)`,
    diffSection,
    ``,
    `Copilot comment:`,
    commentsSection,
  ].join("\n");
}

function isTicsCheck(check: Check): boolean {
  return /\btics/i.test(check.name) || (check.workflow ? /\btics/i.test(check.workflow) : false);
}

function buildTicsRecommendationPrompt(w: Watch, check: Check, summary: string): string {
  const checkName = check.workflow ? `${check.workflow} / ${check.name}` : check.name;
  return [
    `The TICS quality gate CI check (${checkName}) failed on PR #${w.number} (${w.title}).`,
    `Using our conversation context, give a brief recommendation on how to handle it.`,
    `Do not call any tools. Reply with plain text in exactly this format:`,
    `Action: <1 or 2>`,
    `Recommendation: <1-2 concise sentences explaining why>`,
    ``,
    `Actions:`,
    `1 = Fix (real code quality issue or coding standard violation worth fixing)`,
    `2 = Ignore (noisy metric like cyclomatic complexity or stylistic rule not worth refactoring for)`,
    ``,
    `TICS failure summary:`,
    summary,
  ].join("\n");
}

function parseTriageRecommendation(raw: string, maxAction: number): TriageRecommendation {
  const trimmed = raw.trim();
  const actionMatch = trimmed.match(/(?:^|\n)\s*(?:\*\*)?(?:Recommended\s+)?Action(?:\*\*)?\s*:\s*\**(\d+)\b/i);
  const parsedAction = actionMatch ? Number(actionMatch[1]) : undefined;
  const action =
    parsedAction !== undefined && parsedAction >= 1 && parsedAction <= maxAction ? parsedAction : undefined;

  const withoutAction = trimmed
    .replace(/(?:^|\n)\s*(?:\*\*)?(?:Recommended\s+)?Action(?:\*\*)?\s*:[^\n]*/i, "")
    .trim();
  const recMatch = withoutAction.match(/(?:^|\n)\s*(?:\*\*)?Recommendation(?:\*\*)?\s*:\s*([\s\S]+)/i);
  const text = (recMatch ? recMatch[1]! : withoutAction)
    .replace(/\s*\n+\s*/g, " ")
    .trim();

  return { text: text || trimmed, action };
}

type StreamState = "connecting" | "streaming" | "polling";

type Watch = {
  number: number;
  title: string;
  branch: string;
  owner: string;
  repo: string;
  url: string;
  startedAt: string;
  ctx: ExtensionContext;
  abort: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  streamState: StreamState;
  streamProc?: ChildProcess;
  debounceTimer?: ReturnType<typeof setTimeout>;
  startupTimer?: ReturnType<typeof setTimeout>;
  idleTimer?: ReturnType<typeof setInterval>;
  pendingRefresh: boolean;
  polling: boolean;
  seenComments: Set<string>;
  seenChecks: Set<string>;
  resolvableCopilotThreads: Set<string>;
  unsubscribeInput: () => void;
  // Widget state
  checks?: Check[];
  unresolvedThreads?: number;
  copilotNoOpenIssues?: boolean;
  conflicting?: boolean;
  conflictNotified?: boolean;
  approval?: { decision: string | null; approvers: string[]; changeRequesters: string[] };
  activity?: string;
  fixing: boolean;
  error?: string;
  nextPollAt?: number;
  lastActivityAt: number;
};

const STREAM_EVENTS = [
  "com.github.pull_request.review.submitted.v1",
  "com.github.pull_request.state.changed.v1",
  "com.github.pull_request.head.changed.v1",
  "com.github.pull_request.merge_conflict.v1",
  "com.github.pull_request.check_suite.status.changed.v1",
].join(",");
const STREAM_STARTUP_TIMEOUT_MS = 10_000;
const STREAM_DEBOUNCE_MS = 300;
const IDLE_CHECK_INTERVAL_MS = 30_000;

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function formatDuration(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

const WIDGET = "watch-pr";
const LOG_TAIL_CHARS = 15_000;

const SUMMARY_PROMPT = `You summarise failing CI jobs for a coding agent that will fix them.
For each failing job give: the job name, the failing step, the exact key error messages
(quote them, include file:line when present), and the most likely cause in one sentence.
Be concise. Do not propose code changes. Ignore noise such as setup steps and warnings unrelated to the failure.`;

const TICS_SUMMARY_PROMPT = `You summarise a failing TICS quality gate CI log for a developer triaging whether to fix or ignore it.
List each failed quality gate item (file, function/metric, delta/reason) and any new coding standard or compiler warning violations (rule, level, delta).
Include the TICS Explorer URL if present. Be concise, use short markdown bullet points, and ignore setup/upload noise.`;

const NO_REPLY_NOTE = `IMPORTANT: Never reply to, react to, resolve, or post PR comments or reviews
(no \`gh pr comment\`, \`gh pr review\`, \`gh api\` comment/review mutations). Only change code.`;

const NO_REPLY_EXCEPT_RESOLVE_COPILOT_NOTE = `IMPORTANT: Never reply to, react to, or post any PR comments or reviews
(no \`gh pr comment\`, \`gh pr review\`, or comment/reply/review/reaction mutations).
Only resolve the accepted Copilot review threads listed above with \`resolveReviewThread\` after pushing the fix — do not comment on the PR at all.`;

const CONFIG_FILE = "watch-pr.json";

function configPaths(ctx: ExtensionContext): string[] {
  const paths = [join(getAgentDir(), CONFIG_FILE)];
  if (ctx.isProjectTrusted()) paths.push(join(ctx.cwd, CONFIG_DIR_NAME, CONFIG_FILE));
  return paths;
}

// Throws on unreadable or malformed config files.
function loadConfig(ctx: ExtensionContext): Partial<WatchSettings> {
  let merged: Partial<WatchSettings> = {};
  for (const path of configPaths(ctx)) {
    if (!existsSync(path)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      throw new Error(`${path}: ${(error as Error).message}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${path}: expected a JSON object`);
    merged = { ...merged, ...(parsed as Partial<WatchSettings>) };
  }
  for (const pattern of Array.isArray(merged.ignoreBodyPatterns) ? merged.ignoreBodyPatterns : []) {
    try {
      new RegExp(String(pattern));
    } catch (error) {
      throw new Error(`invalid ignoreBodyPatterns entry ${JSON.stringify(pattern)}: ${(error as Error).message}`);
    }
  }
  return merged;
}

function readSettings(ctx: ExtensionContext): WatchSettings {
  let raw: Partial<WatchSettings> = {};
  try {
    raw = loadConfig(ctx);
  } catch {
    // Reported when the watch starts; fall back to defaults if it breaks later.
  }
  return {
    summaryModel: typeof raw.summaryModel === "string" && raw.summaryModel ? raw.summaryModel : "haiku",
    intervalSeconds:
      typeof raw.intervalSeconds === "number" && raw.intervalSeconds >= 5 ? raw.intervalSeconds : 30,
    idleTimeoutMinutes:
      typeof raw.idleTimeoutMinutes === "number" && raw.idleTimeoutMinutes > 0 ? raw.idleTimeoutMinutes : 60,
    ignoreAuthors: Array.isArray(raw.ignoreAuthors) ? raw.ignoreAuthors.map(String) : [],
    ignoreBodyPatterns: Array.isArray(raw.ignoreBodyPatterns) ? raw.ignoreBodyPatterns.map(String) : [],
  };
}

function resolveSummaryModel(ctx: ExtensionContext, spec: string) {
  const available = ctx.modelRegistry.getAvailable();
  const slash = spec.indexOf("/");
  if (slash > 0) {
    const exact = ctx.modelRegistry.find(spec.slice(0, slash), spec.slice(slash + 1));
    if (exact) return exact;
  }
  const exactId = available.filter((m) => m.id === spec);
  const fuzzy = available.filter((m) => m.id.toLowerCase().includes(spec.toLowerCase()));
  for (const candidates of [exactId, fuzzy]) {
    if (candidates.length === 0) continue;
    // Prefer the active provider, then the newest-looking id.
    const sameProvider = candidates.filter((m) => m.provider === ctx.model?.provider);
    const pool = sameProvider.length > 0 ? sameProvider : candidates;
    return [...pool].sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }))[0];
  }
  return ctx.model;
}

function isResolveOnlyGraphqlMutation(segment: string): boolean {
  if (!/\bresolveReviewThread\b/.test(segment)) return false;
  if (/--input\b|\$\(|`/.test(segment)) return false;
  if (/(?:^|\s)(?:-f|-F|--field|--raw-field)(?:\s+|=)query=@/.test(segment)) return false;
  const cleaned = segment.replace(/\bmutation(?:\s+[A-Za-z_]\w*)?\s*\(/gi, " ");
  const calls = [...cleaned.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)].map((m) => m[1]!);
  return calls.length > 0 && calls.every((name) => name === "resolveReviewThread");
}

function isAllowedCopilotResolve(
  command: string,
  segment: string,
  allowedResolveThreadIds?: ReadonlySet<string>,
): boolean {
  if (!allowedResolveThreadIds || allowedResolveThreadIds.size === 0) return false;
  if (!isResolveOnlyGraphqlMutation(segment)) return false;
  const mentionedAllowed = [...allowedResolveThreadIds].some((id) => command.includes(id));
  if (!mentionedAllowed) return false;
  const prrtIds = [...command.matchAll(/\bPRRT_[A-Za-z0-9_-]+\b/g)].map((m) => m[0]);
  return prrtIds.every((id) => allowedResolveThreadIds.has(id));
}

// Best-effort detection of gh commands that post or edit PR comments/reviews.
function postsPrComment(command: string, allowedResolveThreadIds?: ReadonlySet<string>): boolean {
  if (/\bgh\s+(pr|issue)\s+(comment|review)\b/.test(command)) return true;
  for (const segment of command.split(/&&|\|\||;|\n|\|/)) {
    if (!/\bgh\s+api\b/.test(segment)) continue;
    if (/\bgraphql\b/.test(segment) && /\bmutation\b/i.test(segment)) {
      if (isAllowedCopilotResolve(command, segment, allowedResolveThreadIds)) continue;
      return true;
    }
    if (!/(comments|reviews|replies|reactions)/.test(segment)) continue;
    const writes =
      /(-X|--method)\s*['"]?(POST|PATCH|PUT|DELETE)/i.test(segment) ||
      /(^|\s)(-f|-F|--field|--raw-field|--input)(\s|=)/.test(segment);
    if (writes) return true;
  }
  return false;
}

export default function (pi: ExtensionAPI) {
  const watches = new Map<number, Watch>();
  // True from sending a fix prompt until the agent picks it up, so only one PR's prompt is queued at a time.
  let promptInFlight = false;
  // True while the Copilot triage UI is open, so Escape goes to the UI and other PRs wait.
  let triaging = false;
  const isActive = (w: Watch) => watches.get(w.number) === w;
  const widgetKey = (w: Watch) => `${WIDGET}-${w.number}`;

  function clearStreamTimers(w: Watch) {
    if (w.debounceTimer) {
      clearTimeout(w.debounceTimer);
      w.debounceTimer = undefined;
    }
    if (w.startupTimer) {
      clearTimeout(w.startupTimer);
      w.startupTimer = undefined;
    }
    if (w.idleTimer) {
      clearInterval(w.idleTimer);
      w.idleTimer = undefined;
    }
  }

  function stopStream(w: Watch) {
    clearStreamTimers(w);
    if (w.streamProc) {
      const proc = w.streamProc;
      w.streamProc = undefined;
      proc.kill("SIGTERM");
    }
  }

  function stop(w: Watch, reason?: string) {
    if (!isActive(w)) return;
    watches.delete(w.number);
    w.abort.abort();
    if (w.timer) {
      clearTimeout(w.timer);
      w.timer = undefined;
    }
    stopStream(w);
    w.unsubscribeInput();
    w.ctx.ui.setWidget(widgetKey(w), undefined);
    if (reason) w.ctx.ui.notify(`Stopped watching PR #${w.number}: ${reason}`, "info");
  }

  function stopAll(reason?: string) {
    for (const w of [...watches.values()]) stop(w, reason);
  }

  function installWidget(w: Watch) {
    w.ctx.ui.setWidget(widgetKey(w), (tui, theme) => {
      let frame = 0;
      const interval = setInterval(() => {
        if (!isActive(w)) return clearInterval(interval);
        frame = (frame + 1) % SPINNER.length;
        tui.requestRender();
      }, 80);
      const sep = theme.fg("dim", " · ");
      const spin = () => theme.fg("accent", SPINNER[frame]!);

      function status(): string | undefined {
        if (w.activity) return w.activity;
        if (w.streamState === "polling" && w.polling) return "polling…";
        if (!w.ctx.isIdle()) return w.fixing ? "agent fixing…" : "paused while agent works";
        if (w.streamState !== "polling") return undefined;
        if (w.nextPollAt && w.nextPollAt - Date.now() >= 1000) return `next poll in ${formatDuration(w.nextPollAt - Date.now())}`;
        return "polling…";
      }
      const busy = () =>
        w.polling || !!w.activity || !w.ctx.isIdle() || !w.nextPollAt || w.nextPollAt - Date.now() < 1000;

      function checksRow(): { icon: string; text: string; sub: string[] } {
        const checks = w.checks;
        if (!checks) return { icon: spin(), text: theme.fg("muted", "loading…"), sub: [] };
        if (checks.length === 0) return { icon: theme.fg("dim", "·"), text: theme.fg("muted", "no checks"), sub: [] };
        const failing = checks.filter((c) => c.bucket === "fail");
        const pending = checks.filter((c) => c.bucket === "pending").length;
        const passed = checks.filter((c) => c.bucket === "pass").length;
        const counts = [
          failing.length > 0 ? theme.fg("error", `${failing.length} failing`) : undefined,
          pending > 0 ? theme.fg("warning", `${pending} pending`) : undefined,
          passed > 0 ? theme.fg("success", `${passed} passed`) : undefined,
        ].filter(Boolean);
        const icon =
          pending > 0 ? spin() : failing.length > 0 ? theme.fg("error", "✗") : theme.fg("success", "✓");
        const sub = failing.slice(0, 3).map((c) => (c.workflow ? `${c.workflow} / ${c.name}` : c.name));
        if (failing.length > 3) sub.push(`+${failing.length - 3} more`);
        return { icon, text: counts.join(sep), sub };
      }

      function commentsRow(): { icon: string; text: string } {
        const n = w.unresolvedThreads;
        if (n === undefined) return { icon: spin(), text: theme.fg("muted", "loading…") };
        if (n > 0) {
          return { icon: theme.fg("warning", "●"), text: theme.fg("warning", `${n} unresolved Copilot thread${n === 1 ? "" : "s"}`) };
        }
        if (w.copilotNoOpenIssues) {
          return { icon: theme.fg("success", "✓"), text: theme.fg("success", "no open issues") };
        }
        return { icon: theme.fg("dim", "·"), text: theme.fg("muted", "no unresolved Copilot threads") };
      }

      function approvalRow(): { icon: string; text: string } {
        const a = w.approval;
        if (!a) return { icon: spin(), text: theme.fg("muted", "loading…") };
        const names = (list: string[]) => theme.fg("dim", ` (${list.map((n) => `@${n}`).join(", ")})`);
        if (a.decision === "APPROVED") {
          return { icon: theme.fg("success", "✓"), text: theme.fg("success", "approved") + names(a.approvers) };
        }
        if (a.decision === "CHANGES_REQUESTED") {
          return { icon: theme.fg("error", "✗"), text: theme.fg("error", "changes requested") + names(a.changeRequesters) };
        }
        if (a.decision === "REVIEW_REQUIRED") {
          return { icon: theme.fg("warning", "●"), text: theme.fg("warning", "waiting for approval") + (a.approvers.length ? names(a.approvers) : "") };
        }
        if (a.approvers.length > 0) {
          return { icon: theme.fg("success", "✓"), text: theme.fg("success", "approved") + names(a.approvers) };
        }
        return { icon: theme.fg("dim", "·"), text: theme.fg("muted", "no approval required") };
      }

      return {
        render(width: number) {
          const tree = (s: string) => theme.fg("dim", s);
          const elapsed = formatDuration(Date.now() - Date.parse(w.startedAt));
          const checks = checksRow();
          const comments = commentsRow();
          const approval = approvalRow();
          const statusText = status();
          const rows: Array<{ text: string; sub?: string[] }> = [
            { text: `${checks.icon} ${theme.bold("Checks")}   ${checks.text}`, sub: checks.sub },
            { text: `${comments.icon} ${theme.bold("Comments")} ${comments.text}` },
            { text: `${approval.icon} ${theme.bold("Approval")} ${approval.text}` },
          ];
          if (w.conflicting) {
            rows.push({ text: `${theme.fg("error", "✗")} ${theme.bold("Conflicts")} ${theme.fg("error", "merge conflicts")}` });
          }
          if (statusText) {
            rows.push({ text: `${busy() ? spin() : theme.fg("dim", "◦")} ${theme.fg("muted", statusText)}` });
          }
          const lines = [
            theme.fg("accent", "● ") +
              theme.fg("accent", theme.bold("Watching PR ")) + hyperlink(theme.fg("accent", theme.bold(`#${w.number}`)), w.url) +
              " " + theme.fg("muted", w.title) +
              " " + theme.fg("dim", `${w.owner}/${w.repo}`) + sep + theme.fg("muted", elapsed),
          ];
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i]!;
            const isLast = i === rows.length - 1;
            lines.push(`${tree(isLast ? "└─" : "├─")} ${row.text}`);
            for (const s of row.sub ?? []) {
              lines.push(`${tree(isLast ? " " : "│")}     ${tree("⎿")} ${theme.fg("muted", s)}`);
            }
          }
          if (w.error) lines.push(`     ${tree("⎿")} ${theme.fg("error", w.error)}`);
          return lines.map((line) => truncateToWidth(line, width));
        },
        invalidate() {},
        dispose() {
          clearInterval(interval);
        },
      };
    });
  }

  async function gh(w: Watch, args: string[]) {
    return pi.exec("gh", args, { cwd: w.ctx.cwd, signal: w.abort.signal, timeout: 60_000 });
  }

  async function fetchChecks(w: Watch): Promise<Check[]> {
    const res = await gh(w, [
      "pr", "checks", String(w.number), "-R", `${w.owner}/${w.repo}`,
      "--json", "name,state,bucket,link,workflow",
    ]);
    // `gh pr checks` exits non-zero for failing/pending checks but still prints JSON.
    const stdout = res.stdout.trim();
    if (stdout) {
      try {
        return JSON.parse(stdout) as Check[];
      } catch {
        // fall through to the error below
      }
    }
    if (/no checks reported/i.test(res.stderr)) return [];
    throw new Error(`gh pr checks: ${res.stderr.trim().split("\n")[0] || `exit ${res.code}`}`);
  }

  async function fetchComments(w: Watch) {
    const query = `query($owner:String!,$repo:String!,$number:Int!){
      repository(owner:$owner,name:$repo){ pullRequest(number:$number){
        state
        mergeable
        reviewDecision
        latestOpinionatedReviews(first:30){ nodes{ state author{login} } }
        comments(last:50){ nodes{ id author{login} body url createdAt } }
        reviews(last:50){ nodes{ id author{login} body url createdAt: submittedAt } }
        reviewThreads(last:100){ nodes{ id isResolved path line startLine originalLine originalStartLine diffSide
          comments(first:50){ nodes{ id author{login} body url createdAt diffHunk } } } }
      } } }`;
    const res = await gh(w, [
      "api", "graphql", "-f", `query=${query}`,
      "-F", `owner=${w.owner}`, "-F", `repo=${w.repo}`, "-F", `number=${w.number}`,
    ]);
    if (res.code !== 0) throw new Error(res.stderr.trim() || "gh api graphql failed");
    const pr = JSON.parse(res.stdout).data.repository.pullRequest;
    const toComment = (n: any): Comment => ({
      id: n.id,
      author: n.author?.login ?? "ghost",
      body: (n.body ?? "").trim(),
      url: n.url,
      createdAt: n.createdAt ?? "",
    });
    const prComments = (pr.comments.nodes as any[]).map(toComment);
    const reviews = (pr.reviews.nodes as any[]).map(toComment);
    const latestCopilotComment = [...prComments].reverse().find((c) => isCopilotAuthor(c.author));
    const latestCopilotReview = [...reviews].reverse().find((c) => isCopilotAuthor(c.author));
    const copilotNoOpenIssues =
      (latestCopilotComment ? /\bno open issues\b/i.test(latestCopilotComment.body) : false) ||
      (latestCopilotReview ? /\bno open issues\b/i.test(latestCopilotReview.body) : false);
    return {
      state: pr.state as string,
      conflicting: pr.mergeable === "CONFLICTING",
      copilotNoOpenIssues,
      approval: {
        decision: (pr.reviewDecision ?? null) as string | null,
        approvers: (pr.latestOpinionatedReviews.nodes as any[]).filter((n) => n.state === "APPROVED").map((n) => n.author?.login ?? "ghost"),
        changeRequesters: (pr.latestOpinionatedReviews.nodes as any[]).filter((n) => n.state === "CHANGES_REQUESTED").map((n) => n.author?.login ?? "ghost"),
      },
      general: [...prComments, ...reviews],
      threads: (pr.reviewThreads.nodes as any[])
        .filter((t) => !t.isResolved)
        .map((t): Thread => ({
          id: t.id,
          path: t.path,
          line: t.line ?? t.originalLine ?? undefined,
          startLine: t.startLine ?? t.originalStartLine ?? undefined,
          diffSide: t.diffSide ?? undefined,
          diffHunk: t.comments.nodes[0]?.diffHunk || undefined,
          comments: t.comments.nodes.map(toComment),
        })),
    };
  }

  async function resolveCopilotThread(w: Watch, threadId: string, reason: CopilotResolutionReason): Promise<void> {
    const mutation = `mutation($threadId:ID!,$reason:PullRequestReviewThreadResolutionReason){
      resolveReviewThread(input:{threadId:$threadId,resolutionReason:$reason}){
        thread{ id isResolved }
      }
    }`;
    const res = await gh(w, [
      "api", "graphql", "-f", `query=${mutation}`,
      "-F", `threadId=${threadId}`,
      "-F", `reason=${reason}`,
    ]);
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || `gh api graphql exited ${res.code}`);
    }
    const parsed = JSON.parse(res.stdout) as { errors?: Array<{ message: string }> };
    if (parsed.errors && parsed.errors.length > 0) {
      throw new Error(parsed.errors.map((e) => e.message).join("; "));
    }
  }

  async function recommendIssue(
    w: Watch,
    prompt: string,
    maxAction: number,
    signal: AbortSignal,
  ): Promise<TriageRecommendation> {
    const model = w.ctx.model;
    if (!model) throw new Error("no active model");

    const sessionMessages = convertToLlm(w.ctx.sessionManager.buildSessionProjection().messages);
    const userMessage = {
      role: "user" as const,
      content: [{ type: "text" as const, text: prompt }],
      timestamp: Date.now(),
    };
    const hasLeadingSystem = sessionMessages[0]?.role === "system";
    const context = hasLeadingSystem
      ? { messages: [...sessionMessages, userMessage] }
      : { systemPrompt: w.ctx.getSystemPrompt(), messages: [...sessionMessages, userMessage] };

    const thinkingLevel = pi.getThinkingLevel();
    // Avoid sharing sessionId on Anthropic endpoints that use message threads,
    // since a thread `continue` consumes the main session's stored reply state.
    const anthropicCompat =
      model.api === "anthropic-messages"
        ? (model.compat as { supportsMessageThreads?: boolean } | undefined)
        : undefined;
    const usesAnthropicThreads =
      model.api === "anthropic-messages" &&
      (anthropicCompat?.supportsMessageThreads ?? model.baseUrl.includes("api.anthropic.com"));

    const response = await w.ctx.modelRegistry
      .streamSimple(model, context, {
        signal,
        reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
        sessionId: usesAnthropicThreads ? undefined : w.ctx.sessionManager.getSessionId(),
      })
      .result();
    if (response.stopReason === "error" || response.stopReason === "aborted") {
      throw new Error(response.errorMessage || response.stopReason);
    }
    const text = response.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("\n")
      .trim();
    if (!text) throw new Error("empty recommendation");
    return parseTriageRecommendation(text, maxAction);
  }

  function startRecommendations(
    w: Watch,
    prompts: string[],
    maxAction: number,
    signal: AbortSignal,
  ): Array<Promise<TriageRecommendationState>> {
    const run = (prompt: string): Promise<TriageRecommendationState> =>
      recommendIssue(w, prompt, maxAction, signal).then(
        (recommendation) => ({ status: "ready", recommendation }),
        (error) => ({ status: "error", message: (error as Error).message || "failed" }),
      );

    if (prompts.length === 0) return [];
    // Run the first request alone so it warms the shared prompt-cache prefix
    // before the remaining requests fan out in parallel.
    const first = run(prompts[0]!);
    return [
      first,
      ...prompts.slice(1).map((prompt) =>
        first.then(() => {
          if (signal.aborted) return { status: "error" as const, message: "aborted" };
          return run(prompt);
        }),
      ),
    ];
  }

  async function runTriageUi<A extends string>(
    w: Watch,
    params: {
      title: string;
      subtitle: string;
      url?: string;
      bodyMarkdown: string;
      renderPreview?: (width: number, theme: Theme) => string[];
      options: ReadonlyArray<TriageOption<A>>;
      recommendationPromise: Promise<TriageRecommendationState>;
      blockedMessage: string;
    },
  ): Promise<TriageDecision<A> | null> {
    const { title, subtitle, url, bodyMarkdown, renderPreview, options, recommendationPromise, blockedMessage } = params;

    return w.ctx.ui.custom<TriageDecision<A> | null>(
      (tui, theme, keybindings, done) => {
        let optionIndex = 0;
        let userNavigated = false;
        let editMode = false;
        let scrollOffset = 0;
        let isFocused = false;
        let cachedWidth: number | undefined;
        let cachedLines: string[] | undefined;
        let recState: TriageRecommendationState = { status: "loading" };
        let spinnerFrame = 0;
        let closed = false;

        const markdown = new Markdown(bodyMarkdown, 1, 0, getMarkdownTheme());
        const editorTheme: EditorTheme = {
          borderColor: (s) => theme.fg("accent", s),
          selectList: {
            selectedPrefix: (t) => theme.fg("accent", t),
            selectedText: (t) => theme.fg("accent", t),
            description: (t) => theme.fg("muted", t),
            scrollInfo: (t) => theme.fg("dim", t),
            noMatch: (t) => theme.fg("warning", t),
          },
        };
        const editor = new Editor(tui, editorTheme);

        function syncFocus() {
          editor.focused = isFocused && editMode;
        }

        function invalidate() {
          cachedWidth = undefined;
          cachedLines = undefined;
          markdown.invalidate();
          editor.invalidate();
        }

        function refresh() {
          cachedWidth = undefined;
          cachedLines = undefined;
          tui.requestRender();
        }

        const spinnerInterval = setInterval(() => {
          if (closed || recState.status !== "loading") return;
          spinnerFrame = (spinnerFrame + 1) % SPINNER.length;
          refresh();
        }, 80);

        function finish(decision: TriageDecision<A> | null) {
          if (closed) return;
          closed = true;
          clearInterval(spinnerInterval);
          done(decision);
        }

        void recommendationPromise.then((state) => {
          recState = state;
          if (!userNavigated && !editMode && state.status === "ready" && state.recommendation.action !== undefined) {
            const idx = state.recommendation.action - 1;
            if (idx >= 0 && idx < options.length) optionIndex = idx;
          }
          clearInterval(spinnerInterval);
          if (!closed) refresh();
        });

        editor.onSubmit = (value) => {
          const trimmed = value.trim();
          if (trimmed) {
            finish({ action: "fix-with-steering", steering: trimmed });
          } else {
            editMode = false;
            editor.setText("");
            syncFocus();
            refresh();
          }
        };

        function triggerOption(idx: number) {
          const opt = options[idx];
          if (!opt) return;
          if (opt.action === "fix-with-steering") {
            userNavigated = true;
            optionIndex = idx;
            editMode = true;
            syncFocus();
            refresh();
            return;
          }
          finish({ action: opt.action as Exclude<A, "fix-with-steering"> });
        }

        const component: Focusable & {
          render(width: number): string[];
          handleInput(data: string): void;
          invalidate(): void;
        } = {
          get focused() {
            return isFocused;
          },
          set focused(value: boolean) {
            isFocused = value;
            syncFocus();
          },
          handleInput(data: string) {
            if (editMode) {
              if (matchesKey(data, Key.escape)) {
                editMode = false;
                editor.setText("");
                syncFocus();
                refresh();
                return;
              }
              editor.handleInput(data);
              refresh();
              return;
            }

            if (keybindings.matches(data, "tui.select.up")) {
              userNavigated = true;
              optionIndex = (optionIndex - 1 + options.length) % options.length;
              refresh();
              return;
            }
            if (keybindings.matches(data, "tui.select.down")) {
              userNavigated = true;
              optionIndex = (optionIndex + 1) % options.length;
              refresh();
              return;
            }
            if (keybindings.matches(data, "tui.select.confirm")) {
              triggerOption(optionIndex);
              return;
            }
            if (keybindings.matches(data, "tui.select.cancel")) {
              finish(null);
              return;
            }
            if (matchesKey(data, Key.pageUp) || matchesKey(data, "ctrl+u")) {
              scrollOffset = Math.max(0, scrollOffset - Math.max(1, MAX_ISSUE_BODY_LINES - 2));
              refresh();
              return;
            }
            if (matchesKey(data, Key.pageDown) || matchesKey(data, "ctrl+d")) {
              scrollOffset += Math.max(1, MAX_ISSUE_BODY_LINES - 2);
              refresh();
              return;
            }
            if (/^[1-9]$/.test(data)) {
              const idx = Number(data) - 1;
              if (idx < options.length) triggerOption(idx);
            }
          },
          render(width: number): string[] {
            if (cachedLines && cachedWidth === width) return cachedLines;

            const renderWidth = Math.max(1, width);
            const lines: string[] = [];
            const sep = theme.fg("dim", " · ");

            const addWrappedWithPrefix = (prefix: string, text: string) => {
              const prefixWidth = visibleWidth(prefix);
              if (prefixWidth >= renderWidth) {
                lines.push(...wrapTextWithAnsi(prefix + text, renderWidth));
                return;
              }
              const wrapped = wrapTextWithAnsi(text, renderWidth - prefixWidth);
              const continuation = " ".repeat(prefixWidth);
              for (let i = 0; i < wrapped.length; i++) {
                lines.push(`${i === 0 ? prefix : continuation}${wrapped[i]}`);
              }
            };

            lines.push(theme.fg("accent", "─".repeat(renderWidth)));

            const subtitleText = url ? hyperlink(theme.fg("accent", subtitle), url) : theme.fg("accent", subtitle);
            const header =
              theme.fg("accent", theme.bold(title)) +
              sep +
              theme.fg("muted", `PR #${w.number}`) +
              sep +
              subtitleText;
            addWrappedWithPrefix(" ", header);
            lines.push("");

            const previewLines = renderPreview ? renderPreview(renderWidth, theme) : [];
            const markdownLines = [...markdown.render(renderWidth)];
            const allBodyLines = previewLines.length > 0 ? [...previewLines, "", ...markdownLines] : markdownLines;
            const maxScroll = Math.max(0, allBodyLines.length - MAX_ISSUE_BODY_LINES);
            if (scrollOffset > maxScroll) scrollOffset = maxScroll;
            const visibleBody = allBodyLines.slice(scrollOffset, scrollOffset + MAX_ISSUE_BODY_LINES);
            lines.push(...visibleBody);
            if (allBodyLines.length > MAX_ISSUE_BODY_LINES) {
              const start = scrollOffset + 1;
              const end = scrollOffset + visibleBody.length;
              addWrappedWithPrefix(
                " ",
                theme.fg("dim", `lines ${start}–${end} of ${allBodyLines.length} (PgUp/PgDn to scroll)`),
              );
            }

            lines.push("");
            if (recState.status === "loading") {
              addWrappedWithPrefix(
                " ",
                theme.bold("Recommendation: ") +
                  theme.fg("accent", SPINNER[spinnerFrame]!) +
                  " " +
                  theme.fg("muted", "thinking…"),
              );
            } else if (recState.status === "ready") {
              addWrappedWithPrefix(" ", theme.bold("Recommendation: ") + theme.fg("text", recState.recommendation.text));
            } else {
              addWrappedWithPrefix(
                " ",
                theme.bold("Recommendation: ") + theme.fg("dim", `unavailable (${recState.message})`),
              );
            }

            const recommendedAction = recState.status === "ready" ? recState.recommendation.action : undefined;
            lines.push("");
            for (let i = 0; i < options.length; i++) {
              const opt = options[i]!;
              const selected = i === optionIndex;
              const isRecommended = recommendedAction === i + 1;
              const isSteering = opt.action === "fix-with-steering";
              const prefix = selected ? theme.fg("accent", "> ") : "  ";
              const color = selected || (isSteering && editMode) ? "accent" : "text";
              const showHint = Boolean(opt.hint);
              const label =
                theme.fg(color, `${i + 1}. ${opt.label}${isSteering && editMode ? " ✎" : ""}`) +
                (showHint ? theme.fg("dim", ` (${opt.hint})`) : "") +
                (isRecommended ? theme.fg("success", " · recommended") : "");
              addWrappedWithPrefix(prefix, label);
            }

            if (editMode) {
              lines.push("");
              addWrappedWithPrefix(" ", theme.fg("muted", "Steering instructions:"));
              for (const line of editor.render(Math.max(1, renderWidth - 2))) {
                lines.push(` ${line}`);
              }
            }

            lines.push("");
            const footer = editMode
              ? "Enter to submit · Esc to go back"
              : `↑↓ navigate · 1–${options.length} quick select · Enter to select · Esc to skip`;
            addWrappedWithPrefix(" ", theme.fg("dim", footer));
            lines.push(theme.fg("accent", "─".repeat(renderWidth)));

            cachedWidth = width;
            cachedLines = lines.map((line) => truncateToWidth(line, renderWidth));
            return cachedLines;
          },
          invalidate,
        };

        return component;
      },
      {
        blocked: {
          kind: "question",
          message: blockedMessage,
        },
      },
    );
  }

  async function triageCopilotIssue(
    w: Watch,
    thread: Thread,
    index: number,
    total: number,
    recommendationPromise: Promise<TriageRecommendationState>,
  ): Promise<CopilotDecision | null> {
    const comments = thread.comments;
    const bodyMarkdown =
      comments.length === 1
        ? comments[0]!.body
        : comments.map((c) => `**@${c.author}:**\n\n${c.body}`).join("\n\n---\n\n");

    return runTriageUi(w, {
      title: `Copilot issue ${index + 1}/${total}`,
      subtitle: formatThreadLocation(thread),
      url: comments[0]?.url,
      bodyMarkdown,
      renderPreview: (width, theme) => renderDiffPreview(thread, width, theme),
      options: COPILOT_OPTIONS,
      recommendationPromise,
      blockedMessage: `Copilot issue ${index + 1}/${total} on PR #${w.number}`,
    });
  }

  async function triageTicsIssue(
    w: Watch,
    check: Check,
    summary: string,
    index: number,
    total: number,
    recommendationPromise: Promise<TriageRecommendationState>,
  ): Promise<TicsDecision | null> {
    const checkLabel = check.workflow ? `${check.workflow} / ${check.name}` : check.name;
    const title = total > 1 ? `TICS failure ${index + 1}/${total}` : "TICS failure";

    return runTriageUi(w, {
      title,
      subtitle: checkLabel,
      url: check.link,
      bodyMarkdown: summary,
      options: TICS_OPTIONS,
      recommendationPromise,
      blockedMessage: `${title} on PR #${w.number}`,
    });
  }

  async function failedLog(w: Watch, check: Check): Promise<string | undefined> {
    const job = check.link.match(/\/actions\/runs\/\d+\/job\/(\d+)/)?.[1];
    if (!job) return undefined;
    const res = await gh(w, ["run", "view", "--job", job, "--log-failed", "-R", `${w.owner}/${w.repo}`]);
    const log = res.stdout.trim();
    if (!log) return undefined;
    return log.length > LOG_TAIL_CHARS ? `…${log.slice(-LOG_TAIL_CHARS)}` : log;
  }

  async function summariseFailures(w: Watch, failed: Check[], systemPrompt = SUMMARY_PROMPT): Promise<string> {
    const sections: string[] = [];
    for (const check of failed) {
      const log = await failedLog(w, check).catch(() => undefined);
      sections.push(`## ${check.workflow ? `${check.workflow} / ` : ""}${check.name}\n${check.link}\n\n${log ?? "(no log available)"}`);
    }
    const raw = sections.join("\n\n");
    const settings = readSettings(w.ctx);
    const model = resolveSummaryModel(w.ctx, settings.summaryModel);
    if (!model) return raw;
    w.activity = `summarising ${failed.length} failing check${failed.length === 1 ? "" : "s"} with ${model.id}…`;
    try {
      const response = await w.ctx.modelRegistry.complete(
        model,
        {
          systemPrompt,
          messages: [{ role: "user", content: [{ type: "text", text: raw }], timestamp: Date.now() }],
        },
        { signal: w.abort.signal },
      );
      if (response.stopReason === "error" || response.stopReason === "aborted") throw new Error(response.errorMessage);
      const text = response.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n")
        .trim();
      return text || raw;
    } catch (error) {
      if (w.abort.signal.aborted) throw error;
      return raw;
    }
  }

  function formatComment(c: Comment) {
    return `**@${c.author}** (${c.url}):\n${c.body}`;
  }

  async function poll(w: Watch) {
    const settings = readSettings(w.ctx);
    const ignoredAuthors = new Set(settings.ignoreAuthors);
    const ignoredBodies = settings.ignoreBodyPatterns.flatMap((p) => {
      try {
        return [new RegExp(p)];
      } catch {
        return [];
      }
    });
    const isIgnored = (c: Comment) => ignoredAuthors.has(c.author) || ignoredBodies.some((re) => re.test(c.body));

    const [checks, comments] = await Promise.all([fetchChecks(w), fetchComments(w)]);
    if (!isActive(w)) return;

    if (comments.state !== "OPEN") {
      stop(w, `PR is ${comments.state.toLowerCase()}`);
      return;
    }

    // Comments: unresolved review threads with unseen comments, plus general
    // comments/reviews posted after the watch started.
    const newThreads = comments.threads.filter((t) =>
      t.comments.some((c) => !w.seenComments.has(c.id) && !isIgnored(c)),
    );
    const newGeneral = comments.general.filter(
      (c) => c.body && !w.seenComments.has(c.id) && !isIgnored(c) && c.createdAt >= w.startedAt,
    );

    const copilotThreads = newThreads.filter(isCopilotThread);
    const otherThreads = newThreads.filter((t) => !isCopilotThread(t));
    const copilotGeneral = newGeneral.filter((c) => isCopilotAuthor(c.author));
    const otherGeneral = newGeneral.filter((c) => !isCopilotAuthor(c.author));

    for (const c of copilotGeneral) w.seenComments.add(c.id);

    const failed = checks.filter((c) => c.bucket === "fail" && !w.seenChecks.has(`${c.name}|${c.link}`));
    const ticsFailed = failed.filter(isTicsCheck);
    const regularFailed = failed.filter((c) => !isTicsCheck(c));
    w.checks = checks;
    w.unresolvedThreads = comments.threads.filter(isCopilotThread).length;
    w.copilotNoOpenIssues = comments.copilotNoOpenIssues;
    w.approval = comments.approval;
    w.conflicting = comments.conflicting;
    const newConflict = comments.conflicting && !w.conflictNotified;
    if (!comments.conflicting) w.conflictNotified = false;
    if (checks.some((c) => c.bucket === "pending")) w.lastActivityAt = Date.now();

    if (
      failed.length === 0 &&
      otherThreads.length === 0 &&
      otherGeneral.length === 0 &&
      copilotThreads.length === 0 &&
      !newConflict
    ) {
      return;
    }

    if (failed.length > 0) w.activity = "fetching failed logs…";
    let ciSummary: string | undefined;
    const ticsSummaries: Array<{ check: Check; summary: string }> = [];
    try {
      ciSummary = regularFailed.length > 0 ? await summariseFailures(w, regularFailed) : undefined;
      for (const check of ticsFailed) {
        const summary = await summariseFailures(w, [check], TICS_SUMMARY_PROMPT);
        ticsSummaries.push({ check, summary });
      }
    } finally {
      w.activity = undefined;
    }
    // Bail out if cancelled or the user started something meanwhile.
    if (!isActive(w) || !w.ctx.isIdle() || promptInFlight || triaging) {
      if (isActive(w)) w.pendingRefresh = true;
      return;
    }

    const acceptedTicsIssues: Array<{ check: Check; summary: string; steering?: string }> = [];
    const acceptedCopilotIssues: Array<{ thread: Thread; steering?: string }> = [];
    const pendingResolutions: Array<Promise<boolean>> = [];

    if (ticsSummaries.length > 0) {
      if (w.ctx.mode !== "tui") {
        w.ctx.ui.notify(
          `PR #${w.number}: ${ticsSummaries.length} TICS failure${ticsSummaries.length === 1 ? "" : "s"} require interactive triage`,
          "warning",
        );
        for (const { check } of ticsSummaries) w.seenChecks.add(`${check.name}|${check.link}`);
      } else {
        triaging = true;
        const triageAbort = new AbortController();
        const onWatchAbort = () => triageAbort.abort();
        w.abort.signal.addEventListener("abort", onWatchAbort, { once: true });
        const recommendationPromises = startRecommendations(
          w,
          ticsSummaries.map(({ check, summary }) => buildTicsRecommendationPrompt(w, check, summary)),
          2,
          triageAbort.signal,
        );
        try {
          for (let i = 0; i < ticsSummaries.length; i++) {
            if (!isActive(w)) return;
            const { check, summary } = ticsSummaries[i]!;
            const label = ticsSummaries.length > 1 ? `TICS failure ${i + 1}/${ticsSummaries.length}` : "TICS failure";
            w.activity = `triaging ${label}…`;
            const decision = await triageTicsIssue(
              w,
              check,
              summary,
              i,
              ticsSummaries.length,
              recommendationPromises[i]!,
            );
            w.lastActivityAt = Date.now();
            if (!isActive(w)) return;

            if (!decision) {
              for (let j = i; j < ticsSummaries.length; j++) {
                const c = ticsSummaries[j]!.check;
                w.seenChecks.add(`${c.name}|${c.link}`);
              }
              const remaining = ticsSummaries.length - i;
              w.ctx.ui.notify(
                `Skipped ${remaining} TICS failure${remaining === 1 ? "" : "s"} on PR #${w.number}`,
                "info",
              );
              break;
            }

            w.seenChecks.add(`${check.name}|${check.link}`);

            if (decision.action === "fix") {
              acceptedTicsIssues.push({ check, summary });
            } else if (decision.action === "fix-with-steering") {
              acceptedTicsIssues.push({ check, summary, steering: decision.steering });
            }
          }
        } finally {
          triageAbort.abort();
          w.abort.signal.removeEventListener("abort", onWatchAbort);
          triaging = false;
          w.activity = undefined;
          w.lastActivityAt = Date.now();
        }
      }
    }

    if (copilotThreads.length > 0) {
      if (w.ctx.mode !== "tui") {
        w.ctx.ui.notify(
          `PR #${w.number}: ${copilotThreads.length} Copilot issue${copilotThreads.length === 1 ? "" : "s"} require interactive triage`,
          "warning",
        );
        for (const thread of copilotThreads) {
          for (const c of thread.comments) w.seenComments.add(c.id);
        }
      } else {
        triaging = true;
        const triageAbort = new AbortController();
        const onWatchAbort = () => triageAbort.abort();
        w.abort.signal.addEventListener("abort", onWatchAbort, { once: true });
        const recommendationPromises = startRecommendations(
          w,
          copilotThreads.map((thread) => buildCopilotRecommendationPrompt(w, thread)),
          3,
          triageAbort.signal,
        );
        try {
          for (let i = 0; i < copilotThreads.length; i++) {
            if (!isActive(w)) return;
            const thread = copilotThreads[i]!;
            w.activity = `triaging Copilot issue ${i + 1}/${copilotThreads.length}…`;
            const decision = await triageCopilotIssue(
              w,
              thread,
              i,
              copilotThreads.length,
              recommendationPromises[i]!,
            );
            w.lastActivityAt = Date.now();
            if (!isActive(w)) return;

            if (!decision) {
              for (let j = i; j < copilotThreads.length; j++) {
                for (const c of copilotThreads[j]!.comments) w.seenComments.add(c.id);
              }
              const remaining = copilotThreads.length - i;
              w.ctx.ui.notify(
                `Skipped ${remaining} remaining Copilot issue${remaining === 1 ? "" : "s"} on PR #${w.number}`,
                "info",
              );
              break;
            }

            for (const c of thread.comments) w.seenComments.add(c.id);

            if (decision.action === "fix") {
              acceptedCopilotIssues.push({ thread });
              w.resolvableCopilotThreads.add(thread.id);
            } else if (decision.action === "fix-with-steering") {
              acceptedCopilotIssues.push({ thread, steering: decision.steering });
              w.resolvableCopilotThreads.add(thread.id);
            } else {
              const reason: CopilotResolutionReason = decision.action === "wont-fix" ? "WONT_FIX" : "INVALID";
              pendingResolutions.push(
                resolveCopilotThread(w, thread.id, reason).then(
                  () => {
                    if (w.unresolvedThreads !== undefined && w.unresolvedThreads > 0) {
                      w.unresolvedThreads--;
                    }
                    return true;
                  },
                  (error) => {
                    if (!w.abort.signal.aborted) {
                      w.ctx.ui.notify(
                        `Failed to resolve Copilot thread on PR #${w.number}: ${(error as Error).message}`,
                        "error",
                      );
                    }
                    return false;
                  },
                ),
              );
            }
          }
        } finally {
          triageAbort.abort();
          w.abort.signal.removeEventListener("abort", onWatchAbort);
          triaging = false;
          w.activity = undefined;
          w.lastActivityAt = Date.now();
        }
      }
    }

    if (!isActive(w) || !w.ctx.isIdle() || promptInFlight) {
      if (isActive(w)) w.pendingRefresh = true;
      return;
    }

    w.lastActivityAt = Date.now();
    if (newConflict) w.conflictNotified = true;
    for (const c of regularFailed) w.seenChecks.add(`${c.name}|${c.link}`);
    for (const t of otherThreads) for (const c of t.comments) w.seenComments.add(c.id);
    for (const c of otherGeneral) w.seenComments.add(c.id);

    const hasAgentWork =
      !!ciSummary ||
      acceptedTicsIssues.length > 0 ||
      otherThreads.length > 0 ||
      otherGeneral.length > 0 ||
      acceptedCopilotIssues.length > 0 ||
      newConflict;

    if (!hasAgentWork) {
      if (pendingResolutions.length > 0) {
        void Promise.all(pendingResolutions).then((results) => {
          const resolved = results.filter(Boolean).length;
          if (resolved > 0 && isActive(w)) {
            w.ctx.ui.notify(
              `Resolved ${resolved} Copilot issue${resolved === 1 ? "" : "s"} on PR #${w.number}`,
              "info",
            );
          }
        });
      }
      return;
    }

    const parts = [
      `PR #${w.number}: ${w.title} (${w.url}) needs attention. The issues below are from this PR only.`,
      `Make sure the PR's branch \`${w.branch}\` is the one you change (check out its worktree/branch if you are not already on it).`,
    ];
    if (ciSummary) {
      parts.push(`## Failing CI checks\n\n${ciSummary}\n\nFix the failing checks.`);
    }
    if (acceptedTicsIssues.length > 0) {
      const formatted = acceptedTicsIssues.map(({ check, summary, steering }) => {
        const title = check.workflow ? `${check.workflow} / ${check.name}` : check.name;
        const steeringBlock = steering ? `\n\n**User steering:** ${steering}` : "";
        return `### ${title}\n${check.link}\n\n${summary}${steeringBlock}`;
      });
      parts.push(
        `## Failing TICS quality gate\n\n${formatted.join("\n\n")}\n\nFix the TICS quality gate issues listed above, following any user steering instructions.`,
      );
    }
    if (otherThreads.length > 0 || otherGeneral.length > 0) {
      const sections: string[] = [];
      if (otherThreads.length > 0) {
        sections.push(
          `### Unresolved review threads\n\n` +
            otherThreads
              .map((t) => `#### ${t.path ?? "(file)"}${t.line ? `:${t.line}` : ""}\n\n${t.comments.map(formatComment).join("\n\n")}`)
              .join("\n\n"),
        );
      }
      if (otherGeneral.length > 0) sections.push(`### New PR comments\n\n${otherGeneral.map(formatComment).join("\n\n")}`);
      parts.push(
        `## Review feedback\n\n${sections.join("\n\n")}\n\nAddress the review feedback items above where they are valid.`,
      );
    }
    if (acceptedCopilotIssues.length > 0) {
      const formatted = acceptedCopilotIssues.map(({ thread, steering }, idx) => {
        const heading = `### Issue ${idx + 1}: ${thread.path ?? "(file)"}${thread.line ? `:${thread.line}` : ""} (thread ID: \`${thread.id}\`)`;
        const body = thread.comments.map(formatComment).join("\n\n");
        const steeringBlock = steering ? `\n\n**User steering:** ${steering}` : "";
        return `${heading}\n\n${body}${steeringBlock}`;
      });
      parts.push(
        `## Copilot review issues to fix\n\n${formatted.join("\n\n")}\n\n` +
          `Fix each Copilot issue listed above, following any user steering instructions. ` +
          `After committing and pushing the fix, mark each fixed Copilot thread as resolved without posting any comment on the PR:\n` +
          `\`\`\`bash\n` +
          `gh api graphql -f query='mutation($threadId:ID!){ resolveReviewThread(input:{threadId:$threadId,resolutionReason:ADDRESSED}){ thread{ id isResolved } } }' -F threadId=<THREAD_ID>\n` +
          `\`\`\``,
      );
    }
    if (newConflict) {
      parts.push("## Merge conflicts\n\nThe PR has merge conflicts with its base branch. Merge or rebase the base branch, resolve the conflicts, and push.");
    }
    parts.push(
      "Then commit and push.",
      acceptedCopilotIssues.length > 0 ? NO_REPLY_EXCEPT_RESOLVE_COPILOT_NOTE : NO_REPLY_NOTE,
    );

    w.fixing = true;
    promptInFlight = true;
    pi.sendUserMessage(parts.join("\n\n"));
  }

  function flushPendingRefreshes() {
    for (const w of watches.values()) {
      if (w.streamState === "streaming" && w.pendingRefresh) {
        triggerRefresh(w, 0);
      }
    }
  }

  async function runRefresh(w: Watch) {
    if (!isActive(w)) return;
    if (!w.ctx.isIdle() || w.ctx.hasPendingMessages() || promptInFlight || triaging || w.polling) {
      w.pendingRefresh = true;
      return;
    }
    w.pendingRefresh = false;
    w.polling = true;
    w.fixing = false;
    try {
      await poll(w);
      w.error = undefined;
    } catch (error) {
      if (isActive(w) && !w.abort.signal.aborted) {
        w.error = `poll failed: ${(error as Error).message.split("\n")[0]}`;
      }
    } finally {
      w.polling = false;
      if (isActive(w) && !promptInFlight && !triaging) {
        flushPendingRefreshes();
      }
    }
  }

  function triggerRefresh(w: Watch, delayMs = STREAM_DEBOUNCE_MS) {
    if (!isActive(w) || w.streamState !== "streaming") return;
    w.pendingRefresh = true;
    if (!w.ctx.isIdle() || w.ctx.hasPendingMessages() || promptInFlight || triaging || w.polling) return;
    if (w.debounceTimer) clearTimeout(w.debounceTimer);
    w.debounceTimer = setTimeout(() => {
      w.debounceTimer = undefined;
      void runRefresh(w);
    }, delayMs);
  }

  function fallbackToPolling(w: Watch) {
    if (!isActive(w) || w.abort.signal.aborted || w.streamState === "polling") return;
    const hadInitialPoll = w.checks !== undefined;
    w.streamState = "polling";
    stopStream(w);
    schedule(w, hadInitialPoll ? readSettings(w.ctx).intervalSeconds * 1000 : 0);
  }

  function startStream(w: Watch) {
    if (!w.url.startsWith("https://github.com/")) {
      fallbackToPolling(w);
      return;
    }

    let proc: ChildProcess;
    try {
      proc = spawn(
        "gh",
        ["event", "listen", "--resource", w.url, "--follow", "--event", STREAM_EVENTS],
        { cwd: w.ctx.cwd, stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch {
      fallbackToPolling(w);
      return;
    }
    w.streamProc = proc;

    w.startupTimer = setTimeout(() => {
      if (isActive(w) && w.streamState === "connecting") {
        fallbackToPolling(w);
      }
    }, STREAM_STARTUP_TIMEOUT_MS);

    if (proc.stderr) {
      createInterface({ input: proc.stderr }).on("line", (line) => {
        if (!isActive(w) || w.streamProc !== proc) return;
        if (line.includes("Listening for events")) {
          if (w.startupTimer) {
            clearTimeout(w.startupTimer);
            w.startupTimer = undefined;
          }
          if (w.streamState !== "streaming") {
            w.streamState = "streaming";
            w.idleTimer = setInterval(() => {
              if (!isActive(w) || w.streamState !== "streaming") return;
              if (
                !w.ctx.isIdle() ||
                w.ctx.hasPendingMessages() ||
                triaging ||
                w.checks?.some((c) => c.bucket === "pending")
              ) {
                w.lastActivityAt = Date.now();
              }
              const timeoutMinutes = readSettings(w.ctx).idleTimeoutMinutes;
              if (Date.now() - w.lastActivityAt >= timeoutMinutes * 60_000) {
                stop(w, `no activity for ${formatDuration(timeoutMinutes * 60_000)}`);
                return;
              }
              if (
                w.pendingRefresh &&
                w.ctx.isIdle() &&
                !w.ctx.hasPendingMessages() &&
                !promptInFlight &&
                !triaging &&
                !w.polling
              ) {
                triggerRefresh(w, 0);
              }
            }, IDLE_CHECK_INTERVAL_MS);
          }
          triggerRefresh(w, 0);
        }
      });
    }

    if (proc.stdout) {
      createInterface({ input: proc.stdout }).on("line", (line) => {
        if (!isActive(w) || w.streamProc !== proc) return;
        if (!line.trim()) return;
        w.lastActivityAt = Date.now();
        triggerRefresh(w, STREAM_DEBOUNCE_MS);
      });
    }

    proc.on("error", () => {
      if (w.streamProc === proc) fallbackToPolling(w);
    });

    proc.on("close", () => {
      if (w.streamProc === proc) fallbackToPolling(w);
    });
  }

  function schedule(w: Watch, delayMs: number) {
    if (!isActive(w)) return;
    w.nextPollAt = Date.now() + delayMs;
    w.timer = setTimeout(async () => {
      if (!isActive(w)) return;
      if (!w.ctx.isIdle() || w.ctx.hasPendingMessages() || triaging) w.lastActivityAt = Date.now();
      const timeoutMinutes = readSettings(w.ctx).idleTimeoutMinutes;
      if (Date.now() - w.lastActivityAt >= timeoutMinutes * 60_000) {
        stop(w, `no activity for ${formatDuration(timeoutMinutes * 60_000)}`);
        return;
      }
      if (w.ctx.isIdle() && !w.ctx.hasPendingMessages() && !promptInFlight && !triaging && !w.polling) {
        await runRefresh(w);
      }
      schedule(w, readSettings(w.ctx).intervalSeconds * 1000);
    }, delayMs);
  }

  type StartResult = { ok: boolean; message: string; level: "info" | "warning" | "error" };

  async function startOne(ctx: ExtensionContext, ref: string | undefined): Promise<StartResult & { w?: Watch }> {
    const args = ["pr", "view", ...(ref ? [ref] : []), "--json", "number,url,state,title,headRefName"];
    const res = await pi.exec("gh", args, { cwd: ctx.cwd, timeout: 30_000 });
    if (res.code !== 0) {
      const what = ref ? `PR ${ref}` : "the current branch";
      return { ok: false, level: "error", message: `No PR for ${what}: ${res.stderr.trim()}` };
    }
    const pr = JSON.parse(res.stdout) as { number: number; url: string; state: string; title: string; headRefName: string };
    if (pr.state !== "OPEN") {
      return { ok: false, level: "warning", message: `PR #${pr.number} is ${pr.state.toLowerCase()}` };
    }
    const [, owner, repo] = pr.url.match(/github\.com\/([^/]+)\/([^/]+)\/pull\//) ?? [];
    if (!owner || !repo) {
      return { ok: false, level: "error", message: `Cannot parse PR url ${pr.url}` };
    }

    const w: Watch = {
      number: pr.number,
      title: pr.title,
      branch: pr.headRefName,
      owner,
      repo,
      url: pr.url,
      startedAt: new Date().toISOString(),
      ctx,
      abort: new AbortController(),
      streamState: "connecting",
      pendingRefresh: false,
      polling: false,
      seenComments: new Set(),
      seenChecks: new Set(),
      resolvableCopilotThreads: new Set(),
      unsubscribeInput: () => {},
      fixing: false,
      lastActivityAt: Date.now(),
    };
    w.unsubscribeInput = ctx.ui.onTerminalInput((data) => {
      if (!triaging && matchesKey(data, "escape")) stopAll("escape pressed");
      return undefined;
    });
    return { ok: true, level: "info", message: `Watching PR #${pr.number}: ${pr.title} (${pr.url})`, w };
  }

  // No refs: watch the current branch's PR. Otherwise watch each given PR number/url.
  async function start(ctx: ExtensionContext, refs: string[]): Promise<StartResult> {
    stopAll();
    promptInFlight = false;
    try {
      loadConfig(ctx);
    } catch (error) {
      return { ok: false, level: "error", message: `watch-pr config error: ${(error as Error).message}` };
    }
    const unique = [...new Set(refs)];
    const results = [];
    for (const ref of unique.length > 0 ? unique : [undefined]) results.push(await startOne(ctx, ref));
    const messages: string[] = [];
    for (const r of results) {
      messages.push(r.message);
      const w = r.w;
      if (!w) continue;
      if (watches.has(w.number)) {
        w.unsubscribeInput();
        continue;
      }
      watches.set(w.number, w);
      installWidget(w);
      startStream(w);
    }
    const ok = results.some((r) => r.ok);
    const level = ok ? (results.every((r) => r.ok) ? "info" : "warning") : results[0]!.level;
    return { ok, level, message: messages.join("\n") };
  }

  function parseRefs(args: string): string[] {
    return args.split(/[\s,]+/).map((a) => a.replace(/^#/, "")).filter(Boolean);
  }

  pi.registerCommand("watch-pr", {
    description: "Watch the current branch's PR (or the given PR numbers) and fix failing CI checks and review comments",
    handler: async (args, ctx) => {
      const result = await start(ctx, parseRefs(args ?? ""));
      if (!result.ok || result.level !== "info") ctx.ui.notify(result.message, result.level);
    },
  });

  pi.registerTool({
    name: "watch_pr",
    label: "Watch PR",
    description:
      "Start watching open pull requests. With no `prs`, watches the current branch's PR (using the current directory). With one or more PR numbers, watches each of them. While the agent is idle, failing CI checks, merge conflicts and new review comments are polled and sent back as prompts to fix; each prompt covers a single PR and names it. Replaces any existing watches.",
    promptSnippet: "Watch the current branch's PR (or given PR numbers) for failing CI and review comments",
    promptGuidelines: [
      "Use watch_pr right after creating a pull request, or when the user asks to watch, monitor or babysit one or more PRs. Omit `prs` for the current branch's PR.",
    ],
    parameters: Type.Object({
      prs: Type.Optional(
        Type.Array(Type.Union([Type.Number(), Type.String()]), {
          description: "PR numbers (or URLs) to watch. Omit to watch the current branch's PR.",
        }),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const result = await start(ctx, (params.prs ?? []).map((p) => String(p).replace(/^#/, "")));
      return {
        content: [{ type: "text", text: result.message }],
        details: { ok: result.ok },
        isError: !result.ok,
      };
    },
  });

  pi.on("agent_start", async () => {
    promptInFlight = false;
    for (const w of watches.values()) w.lastActivityAt = Date.now();
  });

  pi.on("agent_settled", async () => {
    for (const w of watches.values()) {
      if (w.fixing) w.pendingRefresh = true;
      w.fixing = false;
    }
    flushPendingRefreshes();
  });

  pi.on("tool_call", async (event) => {
    if (watches.size === 0 || !isToolCallEventType("bash", event)) return;
    const allowedThreadIds = new Set<string>();
    for (const w of watches.values()) {
      for (const id of w.resolvableCopilotThreads) allowedThreadIds.add(id);
    }
    if (postsPrComment(event.input.command, allowedThreadIds)) {
      return {
        block: true,
        reason:
          allowedThreadIds.size > 0
            ? "watch-pr: posting PR comments or reviews is not allowed. Only change code and resolve the accepted Copilot review threads."
            : "watch-pr: posting PR comments or reviews is not allowed. Only change code.",
      };
    }
  });

  pi.on("session_shutdown", async () => stopAll());
}
