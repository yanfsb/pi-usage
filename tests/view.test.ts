import { describe, expect, mock, test } from "bun:test";
import {
  analyzeFile,
  buildModelViewRows,
  buildSessionsTab,
  buildViewRows,
  limitRows,
  mergeReports,
  parseLimitsConfig,
  type FileSummary,
  type Period,
  type QuotaRowData,
  type ViewData,
} from "../src/analyze.ts";

const CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const OSC_APC_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|_[^\x07\x1b]*(?:\x07|\x1b\\))/g;
const ANSI_TOKEN_RE = /(\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\))/g;

function stripTerminalSequences(str: string): string {
  return str.replace(OSC_APC_RE, "").replace(CSI_RE, "");
}

function visibleWidth(str: string): number {
  return [...stripTerminalSequences(str)].length;
}

function tokenizeAnsi(text: string): { isAnsi: boolean; value: string }[] {
  const tokens: { isAnsi: boolean; value: string }[] = [];
  let last = 0;
  for (const match of text.matchAll(ANSI_TOKEN_RE)) {
    const index = match.index ?? 0;
    if (index > last) {
      for (const ch of text.slice(last, index)) tokens.push({ isAnsi: false, value: ch });
    }
    tokens.push({ isAnsi: true, value: match[0] });
    last = index + match[0].length;
  }
  if (last < text.length) {
    for (const ch of text.slice(last)) tokens.push({ isAnsi: false, value: ch });
  }
  return tokens;
}

function truncateToWidth(text: string, maxWidth: number, ellipsis = "...", pad = false): string {
  const limit = Math.max(0, Math.floor(maxWidth));
  if (limit === 0) return "";
  const total = visibleWidth(text);
  if (total <= limit) {
    return pad ? `${text}${" ".repeat(limit - total)}` : text;
  }
  const ellipsisWidth = visibleWidth(ellipsis);
  const keep = ellipsisWidth <= limit ? limit - ellipsisWidth : limit;
  const suffix = ellipsisWidth <= limit ? ellipsis : "";
  let out = "";
  let count = 0;
  let sawAnsi = false;
  for (const token of tokenizeAnsi(text)) {
    if (token.isAnsi) {
      out += token.value;
      sawAnsi = true;
      continue;
    }
    if (count >= keep) break;
    out += token.value;
    count += 1;
  }
  const reset = sawAnsi ? "\x1b[0m" : "";
  const result = `${out}${reset}${suffix}`;
  const resultWidth = visibleWidth(result);
  return pad && resultWidth < limit ? `${result}${" ".repeat(limit - resultWidth)}` : result;
}

function wrapTextWithAnsi(text: string, width: number): string[] {
  const limit = Math.max(1, Math.floor(width));
  const lines: string[] = [];
  for (const rawLine of text.split("\n")) {
    const words = rawLine.split(/\s+/).filter((w) => w.length > 0);
    if (words.length === 0) {
      lines.push("");
      continue;
    }
    let current = "";
    let currentWidth = 0;
    let activePrefix = "";
    const updateActive = (chunk: string) => {
      for (const match of chunk.matchAll(ANSI_TOKEN_RE)) {
        const seq = match[0];
        if (seq === "\x1b[0m" || seq === "\x1b[39m" || seq === "\x1b[22m") activePrefix = "";
        else activePrefix += seq;
      }
    };
    for (const word of words) {
      const wWidth = visibleWidth(word);
      if (currentWidth === 0) {
        if (wWidth <= limit) {
          current = word;
          currentWidth = wWidth;
          updateActive(word);
        } else {
          let rest = word;
          while (visibleWidth(rest) > limit) {
            const slice = truncateToWidth(rest, limit, "");
            lines.push(slice);
            const strippedLen = visibleWidth(slice);
            let skipped = 0;
            let rebuilt = "";
            for (const tok of tokenizeAnsi(rest)) {
              if (tok.isAnsi) {
                updateActive(tok.value);
                continue;
              }
              if (skipped < strippedLen) skipped++;
              else rebuilt += tok.value;
            }
            rest = `${activePrefix}${rebuilt}`;
          }
          current = rest;
          currentWidth = visibleWidth(rest);
          updateActive(rest);
        }
        continue;
      }
      if (currentWidth + 1 + wWidth <= limit) {
        current += ` ${word}`;
        currentWidth += 1 + wWidth;
        updateActive(word);
      } else {
        lines.push(activePrefix ? `${current}\x1b[0m` : current);
        current = `${activePrefix}${word}`;
        currentWidth = wWidth;
        updateActive(word);
      }
    }
    if (current.length > 0) lines.push(current);
  }
  return lines;
}

const KEY_MAP: Readonly<Record<string, readonly string[]>> = {
  escape: ["\x1b"],
  "ctrl+c": ["\x03"],
  "ctrl+r": ["\x12"],
  up: ["\x1b[A"],
  down: ["\x1b[B"],
  left: ["\x1b[D"],
  right: ["\x1b[C"],
  tab: ["\t"],
  "shift+tab": ["\x1b[Z"],
  return: ["\r", "\n"],
  enter: ["\r", "\n"],
  backspace: ["\x7f", "\b"],
};

function matchesKey(data: string, keyId: string): boolean {
  return KEY_MAP[keyId]?.includes(data) ?? false;
}

mock.module("@earendil-works/pi-tui", () => ({
  matchesKey,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
}));

const { formatItemLabel, UsageView } = await import("../src/view.ts");

const NOW = Date.parse("2026-08-17T12:00:00.000Z");
const HEADER = `{"type":"session","version":3,"id":"uuid1","timestamp":"2026-08-17T03:30:27.800Z","cwd":"/p"}`;

function makeMessage(ts: string, provider: string, model: string, input: number, output: number, totalTokens: number): string {
  return JSON.stringify({
    type: "message",
    id: `m_${ts}_${model}`,
    parentId: "h",
    timestamp: ts,
    message: {
      role: "assistant",
      provider,
      model,
      usage: { input, output, cacheRead: 0, cacheWrite: 0, totalTokens, cost: { total: 0.12 } },
      stopReason: "stop",
      content: [{ type: "text", text: "ok" }],
    },
  });
}

function makeTheme() {
  const fgCodes: Record<string, string> = {
    accent: "\x1b[33m",
    muted: "\x1b[90m",
    dim: "\x1b[2m",
    warning: "\x1b[35m",
    error: "\x1b[31m",
    borderMuted: "\x1b[38;5;240m",
    syntaxFunction: "\x1b[34m",
    success: "\x1b[32m",
    syntaxNumber: "\x1b[36m",
  };
  return {
    fg: (color: string, text: string) => `${fgCodes[color] ?? "\x1b[37m"}${text}\x1b[39m`,
    bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
  };
}

function makeFixture(sessionCount = 4) {
  const files: FileSummary[] = [];
  for (let i = 0; i < sessionCount; i++) {
    const day = String(17 - (i % 6)).padStart(2, "0");
    const hour = String(10 + (i % 10)).padStart(2, "0");
    const uuid = String(i + 1).padStart(8, "0");
    const fileName = `/tmp/sessions/2026-08-${day}T${hour}-30-00-000Z_${uuid}-aaaa-bbbb-cccc-000000000000.jsonl`;
    files.push(
      analyzeFile(fileName, [
        HEADER,
        makeMessage(`2026-08-${day}T${hour}:31:00.000Z`, "openai-codex", "gpt-6-luna-super-long-name", 10_000 * (i + 1), 2_000, 12_000 * (i + 1)),
        makeMessage(`2026-08-${day}T${hour}:32:00.000Z`, "anthropic", "claude-sonnet-5-5-extended", 5_000, 1_000, 6_000),
        makeMessage(`2026-08-${day}T${hour}:33:00.000Z`, "xai", "grok-4.6-reasoning-model", 3_000, 500, 3_500),
      ]),
    );
  }
  const merged = mergeReports(files, 0);
  const limits = limitRows(merged, parseLimitsConfig(undefined), NOW);

  const mkData = (period: Period): ViewData => ({
    cwd: "/p",
    period,
    sessionsCount: merged.sessions.length,
    skipped: 0,
    totals: merged.totals,
    limits,
    rows: buildViewRows(merged, limits, { period, nowMs: NOW, heatmapByDay: merged.byDay }),
    modelRows: buildModelViewRows(merged, { period, nowMs: NOW }),
  });

  const quota: QuotaRowData = {
    codex: {
      source: "live",
      planType: "Pro",
      windows: [
        { label: "5h", usedPercent: 42, resetsAtMs: NOW + 3_600_000 },
        { label: "weekly", usedPercent: 96, resetsAtMs: NOW + 2 * 86_400_000 },
      ],
    },
    go: {
      source: "live",
      windows: [{ kind: "rolling", status: "ok", percent: 12, resetsAt: new Date(NOW + 3_600_000).toISOString() }],
    },
    xai: {
      source: "unavailable",
      error: "No xAI auth — checked /login xai (auth.json), XAI_API_KEY, settings providers.xai.apiKey",
    },
    zenUsed: false,
    nowMs: NOW,
  };

  return { files, merged, mkData, quota };
}

function createView(opts?: { sessionCount?: number; termRows?: number; period?: Period; quota?: QuotaRowData }) {
  const { files, merged, mkData, quota } = makeFixture(opts?.sessionCount ?? 4);
  let closed = 0;
  let renders = 0;
  const tui = {
    terminal: { rows: opts?.termRows ?? 30, columns: 80 },
    requestRender: () => {
      renders++;
    },
  };
  const view = new UsageView(tui as never, makeTheme() as never, {
    initial: mkData(opts?.period ?? "7d"),
    getFiles: () => files,
    reload: async () => mkData(opts?.period ?? "7d"),
    onPeriod: async (period) => mkData(period),
    loadQuota: async () => opts?.quota ?? quota,
    getSessionsTab: () => ({ rows: buildSessionsTab(merged), count: merged.sessions.length }),
    done: () => {
      closed++;
    },
  });
  return { view, tui, getClosed: () => closed, getRenders: () => renders };
}

describe("UsageView", () => {
  test("never exceeds requested width and frames every view with top/bottom borders", async () => {
    const { view } = createView({ sessionCount: 6, termRows: 40 });
    for (const width of [40, 60, 80, 120]) {
      const checkLines = (lines: string[], label: string) => {
        expect(lines.length).toBeGreaterThan(4);
        const top = stripTerminalSequences(lines[0]!);
        const bottom = stripTerminalSequences(lines.at(-1)!);
        expect(top).toBe("─".repeat(width));
        expect(bottom).toBe("─".repeat(width));
        for (const line of lines) {
          expect(visibleWidth(line), `${label} @ width=${width}`).toBeLessThanOrEqual(width);
        }
      };

      checkLines(view.render(width), "overview");

      view.handleInput("m");
      checkLines(view.render(width), "models");
      view.handleInput("m");

      view.handleInput("\t");
      await new Promise((resolve) => setTimeout(resolve, 10));
      checkLines(view.render(width), "quota");

      view.handleInput("\t");
      checkLines(view.render(width), "sessions");

      view.handleInput("\r");
      checkLines(view.render(width), "drill");
      view.handleInput("\x7f");

      view.handleInput("\t"); // back to usage
    }
  });

  test("aligns step chart baseline and x-axis dates, and wraps long legends", () => {
    const { view } = createView({ sessionCount: 4, termRows: 40 });
    view.handleInput("m");

    const wide = view.render(80).map((line) => stripTerminalSequences(line));
    const teeLine = wide.find((line) => line.includes("┤"))!;
    const axisLine = wide.find((line) => /^\s+0 └/.test(line))!;
    const dateLine = wide[wide.indexOf(axisLine) + 1]!;
    expect(teeLine).toBeDefined();
    expect(axisLine).toBeDefined();
    expect(axisLine.length).toBe(teeLine.length);
    const plotStart = teeLine.indexOf("┤") + 2;
    const firstDateCol = dateLine.search(/\S/);
    expect(firstDateCol).toBeGreaterThanOrEqual(plotStart);

    const narrow = view.render(42).map((line) => stripTerminalSequences(line));
    const legendStart = narrow.findIndex((line) => line.includes("● ") && !line.includes("%)"));
    expect(legendStart).toBeGreaterThan(-1);
    expect(narrow[legendStart + 1]!.trim().length).toBeGreaterThan(0);
    expect(narrow.join("\n")).toContain("grok-4.6-reasoning-mo…");
  });

  test("colors heatmap cells individually and spaces week columns on wide terminals", () => {
    const { view } = createView({ sessionCount: 1, termRows: 40 });
    const raw = view.render(80);
    const monRow = raw.find((line) => stripTerminalSequences(line).trimStart().startsWith("Mon "))!;
    expect(monRow).toBeDefined();
    // Weekday label is muted (\x1b[90m), not accent (\x1b[33m), and empty cells stay dim (\x1b[2m).
    expect(monRow).toContain("\x1b[90mMon \x1b[39m");
    expect(monRow).toContain("\x1b[2m.\x1b[39m");
    expect(monRow).toContain("\x1b[33m█\x1b[39m");
    // 2-column spaced cells on 80-col terminal: ". . ." instead of "..."
    expect(stripTerminalSequences(monRow)).toContain(". . .");

    const wide = view.render(130).map((line) => stripTerminalSequences(line));
    const wideMon = wide.find((line) => line.trimStart().startsWith("Mon "))!;
    expect(wideMon.length).toBeGreaterThan(90);

    const narrow = view.render(28).map((line) => stripTerminalSequences(line));
    const narrowMon = narrow.find((line) => line.trimStart().startsWith("Mon "))!;
    expect(narrowMon).toContain("...");
  });

  test("stacks stats and model cards on narrow widths and keeps wide stats cohesive", () => {
    const { view } = createView({ sessionCount: 2, termRows: 40 });

    const narrowStats = view.render(50).map((line) => stripTerminalSequences(line));
    expect(narrowStats.some((line) => line.trim() === "Favorite model: gpt-6-luna-super-long…")).toBe(true);
    expect(narrowStats.some((line) => line.trim() === "Total tokens: 55k")).toBe(true);

    const ultraWideStats = view.render(140).map((line) => stripTerminalSequences(line));
    const favLine = ultraWideStats.find((line) => line.includes("Favorite model:"))!;
    expect(favLine.indexOf("Total tokens:")).toBeLessThan(55);

    view.handleInput("m");
    const wideModels = view.render(80).map((line) => stripTerminalSequences(line));
    const cardTitleLine = wideModels.find((line) => line.includes("● ") && line.includes("%)"))!;
    const cardDetailLine = wideModels[wideModels.indexOf(cardTitleLine) + 1]!;
    const rightDot = cardTitleLine.indexOf("●", cardTitleLine.indexOf("●") + 1);
    const rightIn = cardDetailLine.indexOf("In:", cardDetailLine.indexOf("In:") + 1);
    expect(rightDot).toBeGreaterThan(20);
    expect(rightIn).toBe(rightDot + 2);

    const narrowModels = view.render(60).map((line) => stripTerminalSequences(line));
    const singleCardLines = narrowModels.filter((line) => line.includes("● ") && line.includes("%)"));
    for (const line of singleCardLines) {
      expect(line.indexOf("●", line.indexOf("●") + 1)).toBe(-1);
    }
  });

  test("preserves OpenCode Go plan cap, wraps info hints, and stacks narrow quota bars", async () => {
    const { view } = createView({ sessionCount: 2, termRows: 40 });
    view.handleInput("\t");
    await new Promise((resolve) => setTimeout(resolve, 10));

    const plain80 = view.render(80).map((line) => stripTerminalSequences(line));
    expect(plain80.some((line) => line.includes("of $12 · resets in 1h 0m"))).toBe(true);
    // Wrapped error hint must keep the full ending instead of clipping mid-word.
    expect(plain80.join("\n")).toContain("providers.xai.apiKey");

    const plain26 = view.render(26).map((line) => stripTerminalSequences(line));
    const barIdx = plain26.findIndex((line) => line.includes("████") && line.includes("─"));
    expect(barIdx).toBeGreaterThan(-1);
    expect(plain26[barIdx]).not.toContain("resets in");
    expect(plain26[barIdx + 1]).toContain("resets in");
  });

  test("scrolls long session lists, prettifies labels, supports drill stack and keybindings", async () => {
    const { view, getClosed } = createView({ sessionCount: 20, termRows: 24, period: "1d" });

    // 1d period highlights Today pill
    const overview = view.render(80);
    const pillLine = overview.find((line) => stripTerminalSequences(line).includes("Today"))!;
    expect(pillLine).toContain("\x1b[1m\x1b[33mToday\x1b[39m\x1b[22m");

    // Shift+Tab moves backwards from Usage -> Sessions
    view.handleInput("\x1b[Z");
    const sessionsTop = view.render(80).map((line) => stripTerminalSequences(line));
    expect(sessionsTop.length).toBeLessThanOrEqual(22); // termRows - 2
    expect(sessionsTop.some((line) => line.includes("(1/20 · ↑↓ scroll)"))).toBe(true);
    expect(sessionsTop.some((line) => line.includes("08-17 18:30"))).toBe(true);

    // Move down past the initial viewport window
    for (let i = 0; i < 8; i++) view.handleInput("j");
    const sessionsScrolled = view.render(80).map((line) => stripTerminalSequences(line));
    expect(sessionsScrolled.some((line) => line.includes("(9/20 · ↑↓ scroll)"))).toBe(true);

    // Multi-level drill-down stack: Session -> Model -> Session, then Backspace pops 1 level at a time
    view.handleInput("\r");
    const level1 = view.render(80).map((line) => stripTerminalSequences(line));
    expect(level1.some((line) => line.includes("By model"))).toBe(true);

    view.handleInput("\r");
    const level2 = view.render(80).map((line) => stripTerminalSequences(line));
    expect(level2.some((line) => line.includes("Model openai-codex/"))).toBe(true);

    view.handleInput("\x7f");
    const backTo1 = view.render(80).map((line) => stripTerminalSequences(line));
    expect(backTo1.some((line) => line.includes("By model"))).toBe(true);

    view.handleInput("\x7f");
    const backToSessions = view.render(80).map((line) => stripTerminalSequences(line));
    expect(backToSessions.some((line) => line.includes("(9/20 · ↑↓ scroll)"))).toBe(true);

    // Ctrl+C closes view
    view.handleInput("\x03");
    expect(getClosed()).toBe(1);
  });

  test("enforces maxTotalLines and supports bodyScroll on Overview, Models, and Quota", async () => {
    const { view } = createView({ sessionCount: 4, termRows: 16 });
    const checkViewport = (lines: string[]) => {
      expect(lines.length).toBeLessThanOrEqual(14); // termRows - 2
      expect(stripTerminalSequences(lines[0]!)).toBe("─".repeat(80));
      expect(stripTerminalSequences(lines.at(-1)!)).toBe("─".repeat(80));
    };

    const ov1 = view.render(80).map((l) => stripTerminalSequences(l));
    checkViewport(ov1);
    expect(ov1.some((l) => l.includes("↑↓ scroll"))).toBe(true);
    view.handleInput("j");
    view.handleInput("j");
    const ov2 = view.render(80).map((l) => stripTerminalSequences(l));
    checkViewport(ov2);
    expect(ov2).not.toEqual(ov1);

    view.handleInput("m");
    const md = view.render(80).map((l) => stripTerminalSequences(l));
    checkViewport(md);

    view.handleInput("\t");
    await new Promise((resolve) => setTimeout(resolve, 10));
    const qt = view.render(80).map((l) => stripTerminalSequences(l));
    checkViewport(qt);
  });

  test("Sessions items use full horizontal layout on wide terminals", () => {
    const { view } = createView({ sessionCount: 3, termRows: 40 });
    view.handleInput("\x1b[Z");
    const lines = view.render(120).map((l) => stripTerminalSequences(l));
    const itemLine = lines.find((l) => l.includes("00000003"))!;
    expect(itemLine).toBeDefined();
    expect(itemLine).toContain("█");
    expect(itemLine).toContain("46k · 1d 14h 59m");
    expect(itemLine.length).toBe(119); // 1-col left pad + 118 innerWidth
  });

  test("renders scope badge and toggles between All projects and Current project with p", async () => {
    const { files, merged, mkData, quota } = makeFixture(2);
    const tui = { terminal: { rows: 30, columns: 80 }, requestRender: () => {} };
    let scope: "all" | "project" = "all";
    const view = new UsageView(tui as never, makeTheme() as never, {
      initial: { ...mkData("7d"), scope: "all" },
      getFiles: () => files,
      reload: async () => ({ ...mkData("7d"), scope }),
      onPeriod: async (p) => ({ ...mkData(p), scope }),
      onScope: async (next) => {
        scope = next;
        return { ...mkData("7d"), scope };
      },
      loadQuota: async () => quota,
      getSessionsTab: () => ({ rows: buildSessionsTab(merged), count: merged.sessions.length }),
      done: () => {},
    });

    const initial = view.render(80).map((l) => stripTerminalSequences(l));
    expect(initial.some((l) => l.includes("All projects"))).toBe(true);
    expect(initial.some((l) => l.includes("p scope"))).toBe(true);

    view.handleInput("p");
    await new Promise((resolve) => setTimeout(resolve, 10));
    const toggled = view.render(80).map((l) => stripTerminalSequences(l));
    expect(scope).toBe("project");
    expect(toggled.some((l) => l.includes("Current project"))).toBe(true);
  });

  test("formatItemLabel prettifies Pi session filenames and leaves others intact", () => {
    expect(formatItemLabel("2026-11-24T00-14-51-123Z_01a20ae7-1234-5678-9abc-def012345678.jsonl")).toBe(
      "11-24 00:14 · 01a20ae7",
    );
    expect(formatItemLabel("custom-session.jsonl")).toBe("custom-session.jsonl");
  });
});
