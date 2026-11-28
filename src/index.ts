import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  analyzeFile,
  buildModelViewRows,
  buildSessionsTab,
  buildViewRows,
  encodeProjectDir,
  limitRows,
  mergeReports,
  parseLimitsConfig,
  periodSince,
  renderReport,
  type FileSummary,
  type LimitsConfig,
  type Period,
  type QuotaRowData,
  type UsageRow,
  type UsageScope,
  type ViewData,
} from "./analyze.ts";
import {
  fetchCodexUsage,
  fetchGoUsage,
  fetchNumesUsage,
  fetchXaiUsage,
  findCodexCreds,
  findGoApiKey,
  findNumesApiKey,
  findXaiCreds,
  GO_KEY_HINT,
  NUMES_KEY_HINT,
  XAI_KEY_HINT,
} from "./providers.ts";
import { UsageView } from "./view.ts";

const MAX_SESSION_BYTES = 25 * 1024 * 1024;

/** Resolve the sessions root (~/.pi/agent/sessions or equivalent). The
 * SessionManager reports its storage dir; fall back to the current session
 * file's location and finally the conventional agent-dir path. */
function resolveSessionsRoot(ctx: ExtensionContext): string {
  try {
    const dir = ctx.sessionManager.getSessionDir();
    if (dir) return dir;
  } catch {
    // fall through to env/path fallbacks
  }
  const sessionFile = process.env.PI_SESSION_FILE;
  if (sessionFile) return join(sessionFile, "..", "..");
  return join(homedir(), ".pi", "agent", "sessions");
}

/** Read the optional `usageLimits` block from settings.json (read-only — this
 * package never writes it; see the package README). Any failure falls back to
 * DEFAULT_LIMITS. */
function readLimitsConfig(): LimitsConfig {
  try {
    const raw = JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "settings.json"), "utf8")) as Record<
      string,
      unknown
    >;
    return parseLimitsConfig(raw?.usageLimits);
  } catch {
    return parseLimitsConfig(undefined);
  }
}

interface SessionEntry {
  path: string;
  size: number;
  mtimeMs: number;
  isCurrentProject: boolean;
}

function collectDirSessions(
  dir: string,
  isCurrentProject: boolean,
  out: SessionEntry[],
): number {
  let skipped = 0;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const file = join(dir, name);
    try {
      const stat = statSync(file);
      if (!stat.isFile()) continue;
      if (stat.size > MAX_SESSION_BYTES) {
        skipped += 1;
        continue;
      }
      out.push({ path: file, size: stat.size, mtimeMs: stat.mtimeMs, isCurrentProject });
    } catch {
      skipped += 1;
    }
  }
  return skipped;
}

function listSessionEntries(
  sessionsRoot: string,
  currentProjectDir?: string,
): { entries: SessionEntry[]; skipped: number } {
  const entries: SessionEntry[] = [];
  let skipped = 0;
  if (!existsSync(sessionsRoot)) return { entries, skipped };

  const projectPrefix = currentProjectDir ? `${currentProjectDir}${sep}` : undefined;
  skipped += collectDirSessions(sessionsRoot, currentProjectDir === sessionsRoot, entries);

  let children: string[];
  try {
    children = readdirSync(sessionsRoot);
  } catch {
    return { entries, skipped };
  }
  for (const name of children) {
    if (name.endsWith(".jsonl")) continue;
    const childDir = join(sessionsRoot, name);
    try {
      if (!statSync(childDir).isDirectory()) continue;
    } catch {
      continue;
    }
    const isCurrent = childDir === currentProjectDir || Boolean(projectPrefix && childDir.startsWith(projectPrefix));
    skipped += collectDirSessions(childDir, isCurrent, entries);
  }
  return { entries, skipped };
}

export default function usageExtension(pi: ExtensionAPI): void {
  pi.registerCommand("usage", {
    description: "Show token and cost usage from local session history: /usage",
    handler: async (_args, ctx) => {
      const rawDir = resolveSessionsRoot(ctx);
      const encoded = encodeProjectDir(ctx.cwd);
      // SessionManager may report the project dir (--<cwd>--) instead of the root.
      const sessionsRoot = basename(rawDir) === encoded ? dirname(rawDir) : rawDir;
      const currentProjectDir = existsSync(join(sessionsRoot, encoded))
        ? join(sessionsRoot, encoded)
        : basename(rawDir) === encoded
          ? rawDir
          : undefined;

      if (!existsSync(sessionsRoot)) {
        ctx.ui.notify("No session history found.", "info");
        return;
      }

      const summaryCache = new Map<string, { mtimeMs: number; size: number; summary: FileSummary }>();
      const analyzeEntries = (entries: readonly SessionEntry[], since?: number): FileSummary[] => {
        const summaries: FileSummary[] = [];
        for (const entry of entries) {
          if (since !== undefined) {
            if (entry.mtimeMs < since) continue;
            try {
              const content = readFileSync(entry.path, "utf8");
              summaries.push(analyzeFile(entry.path, content.split("\n"), since));
            } catch {
              // ignore transient read errors
            }
            continue;
          }
          const cached = summaryCache.get(entry.path);
          if (cached && cached.mtimeMs === entry.mtimeMs && cached.size === entry.size) {
            summaries.push(cached.summary);
            continue;
          }
          try {
            const content = readFileSync(entry.path, "utf8");
            const summary = analyzeFile(entry.path, content.split("\n"));
            summaryCache.set(entry.path, { mtimeMs: entry.mtimeMs, size: entry.size, summary });
            summaries.push(summary);
          } catch {
            // ignore transient read errors
          }
        }
        return summaries;
      };

      let { entries: allEntries, skipped: totalSkipped } = listSessionEntries(sessionsRoot, currentProjectDir);
      if (allEntries.length === 0) {
        ctx.ui.notify(
          totalSkipped > 0
            ? `No readable session history (${totalSkipped} unreadable).`
            : "No session history found.",
          "info",
        );
        return;
      }

      if (ctx.mode !== "tui") {
        const merged = mergeReports(analyzeEntries(allEntries), totalSkipped);
        ctx.ui.notify(renderReport({ cwd: "All projects", ...merged }), "info");
        return;
      }

      // --- Interactive Claude-Code-style usage screen --------------------
      let scope: UsageScope = "all";
      let period: Period = "7d";
      const scopedEntries = (): SessionEntry[] =>
        scope === "project" ? allEntries.filter((entry) => entry.isCurrentProject) : allEntries;

      let fullSummaries = analyzeEntries(scopedEntries());
      let fullMerged = mergeReports(fullSummaries, totalSkipped);
      let limits = limitRows(fullMerged, readLimitsConfig(), Date.now());
      let sessionsTabRows: UsageRow[] = [];
      let sessionsTotal = 0;

      const rebuildScopeState = (): void => {
        fullSummaries = analyzeEntries(scopedEntries());
        fullMerged = mergeReports(fullSummaries, totalSkipped);
        limits = limitRows(fullMerged, readLimitsConfig(), Date.now());
        sessionsTotal = fullMerged.sessions.length;
        sessionsTabRows = buildSessionsTab(fullMerged);
      };
      rebuildScopeState();

      const mkData = (): ViewData => {
        const nowMs = Date.now();
        const since = periodSince(period, nowMs);
        const report =
          since === undefined
            ? fullMerged
            : mergeReports(analyzeEntries(scopedEntries(), since), totalSkipped);
        return {
          cwd: scope === "project" ? ctx.cwd : "All projects",
          period,
          scope,
          sessionsCount: report.sessions.length,
          skipped: report.skipped,
          totals: report.totals,
          limits,
          rows: buildViewRows(report, limits, { period, nowMs, heatmapByDay: fullMerged.byDay }),
          modelRows: buildModelViewRows(report, { period, nowMs }),
        };
      };

      const refresh = (): void => {
        const fresh = listSessionEntries(sessionsRoot, currentProjectDir);
        allEntries = fresh.entries;
        totalSkipped = fresh.skipped;
        rebuildScopeState();
      };

      /** Lazy quota fetch (first Quota-tab show and on `r`): reads the Codex
       * SSO tokens, the OpenCode Go key, xAI OAuth/API credentials, and Numes
       * API key, then queries endpoints in parallel. Keys/tokens never leave
       * this closure as strings in logs. */
      const loadQuota = async (): Promise<QuotaRowData> => {
        const zenUsed = fullSummaries.some((file) =>
          [...file.byModel.keys()].some((key) => key.startsWith("opencode/")),
        );
        const codexCreds = findCodexCreds();
        const goKey = findGoApiKey();
        const xaiCreds = findXaiCreds();
        const numesKey = findNumesApiKey();
        const [codex, go, xai, numes] = await Promise.all([
          codexCreds
            ? fetchCodexUsage(codexCreds)
            : Promise.resolve({
                source: "unavailable" as const,
                error: "No Codex auth found — run `codex login` (creates ~/.codex/auth.json)",
              }),
          goKey
            ? fetchGoUsage(goKey)
            : Promise.resolve({ source: "unavailable" as const, error: GO_KEY_HINT }),
          xaiCreds
            ? fetchXaiUsage(xaiCreds)
            : Promise.resolve({ source: "unavailable" as const, error: XAI_KEY_HINT }),
          numesKey
            ? fetchNumesUsage(numesKey)
            : Promise.resolve({ source: "unavailable" as const, error: NUMES_KEY_HINT }),
        ]);
        return { codex, go, xai, numes, zenUsed, nowMs: Date.now() };
      };

      await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
        return new UsageView(tui, theme, {
          initial: mkData(),
          getFiles: () => fullSummaries,
          reload: async () => {
            refresh();
            return mkData();
          },
          onPeriod: async (next: Period) => {
            period = next;
            return mkData();
          },
          onScope: async (next: UsageScope) => {
            scope = next;
            rebuildScopeState();
            return mkData();
          },
          loadQuota,
          getSessionsTab: (): { rows: UsageRow[]; count: number } => ({
            rows: sessionsTabRows,
            count: sessionsTotal,
          }),
          done,
        });
      });
    },
  });
}
