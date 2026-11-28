import type { Component, TUI } from "@earendil-works/pi-tui";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  buildQuotaRows,
  chartColumnsPerDay,
  drillRows,
  formatTokens,
  meterSegments,
  renderHeatmapLines,
  renderOutlineChart,
  seriesColorAt,
  TAB_LABELS,
  widenSeries,
  xAxisDateLine,
  yAxisLabels,
  type DrillKind,
  type FileSummary,
  type Period,
  type QuotaRowData,
  type TabId,
  type UsageRow,
  type UsageScope,
  type ViewData,
} from "./analyze.ts";
import { getUsageRowLayout } from "./layout.ts";

/**
 * Interactive `/usage` screen, modeled on Claude Code's Usage settings view.
 * Replaces the chat area (via `ctx.ui.custom`) until Esc/q/Ctrl+C closes it.
 *
 * Tabs: Usage (Claude Code /stats Overview heatmap + Models outline chart),
 * Quota (provider cards), Sessions (session cards). On Usage, `m` toggles
 * Overview/Models and `r` cycles Last 7 / Last 30 / All time.
 *
 * This file is deliberately thin: all row/bar/limit math lives in analyze.ts
 * (pure, unit-tested) and all network/credential work in providers.ts.
 * Rendering is layout only.
 */

const SESSION_FILENAME_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-\d{2}(?:-\d+Z)?_([0-9a-f]{8})(?:-[0-9a-f-]+)?\.jsonl$/i;

export function formatItemLabel(label: string): string {
  const match = label.match(SESSION_FILENAME_RE);
  if (!match) return label;
  return `${match[1]!.slice(5)} ${match[2]}:${match[3]} · ${match[4]}`;
}

export class UsageView implements Component {
  private data: ViewData;
  private selected = 0; // index into currentRows() (walked over item rows only)
  private detailStack: { rows: UsageRow[]; selected: number }[] = [];
  private bodyScroll = 0;
  private reloading = false;
  private gen = 0; // guards against stale async period/reload results
  private version = 0;
  private cachedWidth = -1;
  private cachedRows = -1;
  private cachedVersion = -1;
  private cachedLines: string[] = [];
  private tab: TabId = "usage";
  private usagePane: "overview" | "models" = "overview";
  private quotaData: QuotaRowData | null = null;
  private quotaLoading = false;
  private quotaGen = 0; // guards stale async quota fetches

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly deps: {
      initial: ViewData;
      getFiles(): FileSummary[];
      reload(): Promise<ViewData>;
      onPeriod(period: Period): Promise<ViewData>;
      onScope?(scope: UsageScope): Promise<ViewData>;
      loadQuota(): Promise<QuotaRowData>;
      getSessionsTab(): { rows: UsageRow[]; count: number };
      done(): void;
    },
  ) {
    this.data = deps.initial;
    this.snapSelected();
  }

  private activeDetail(): { rows: UsageRow[]; selected: number } | undefined {
    return this.detailStack.at(-1);
  }

  /** Point the selection at the first selectable item row of the current view
   * (limits/section/info/quota rows are not selectable). */
  private snapSelected(): void {
    const detail = this.activeDetail();
    const rows = detail ? detail.rows : this.currentRows();
    const idx = rows.findIndex((row) => row.kind === "item");
    if (detail) detail.selected = idx === -1 ? 0 : idx;
    else this.selected = idx === -1 ? 0 : idx;
  }

  handleInput(data: string): boolean {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q" || data === "Q") {
      this.deps.done();
      return true;
    }
    if (this.reloading) return true; // drop everything else while refreshing

    const detail = this.activeDetail();
    const rows = detail ? detail.rows : this.currentRows();
    const selected = detail ? detail.selected : this.selected;
    const hasItems = rows.some((row) => row.kind === "item");

    if (matchesKey(data, "up") || data === "k" || data === "K") {
      if (hasItems) this.move(rows, -1);
      else if (this.bodyScroll > 0) {
        this.bodyScroll -= 1;
        this.bump();
      }
    } else if (matchesKey(data, "down") || data === "j" || data === "J") {
      if (hasItems) this.move(rows, +1);
      else {
        this.bodyScroll += 1;
        this.bump();
      }
    } else if (matchesKey(data, "left") || matchesKey(data, "shift+tab")) this.switchTab(-1);
    else if (matchesKey(data, "right") || matchesKey(data, "tab")) this.switchTab(+1);
    else if (matchesKey(data, "return") || matchesKey(data, "enter") || data === " ") {
      const row = rows[selected];
      if (row?.kind === "item") this.openDrill(row);
    } else if (matchesKey(data, "backspace")) {
      if (this.detailStack.length > 0) {
        this.detailStack.pop();
        this.bodyScroll = 0;
        this.bump();
      }
    } else if (matchesKey(data, "ctrl+r")) {
      if (this.tab === "quota") this.loadQuota();
      else this.reload();
    } else if (!detail && this.deps.onScope && this.tab !== "quota" && (data === "p" || data === "P")) {
      const nextScope: UsageScope = this.data.scope === "project" ? "all" : "project";
      void this.swapScope(nextScope);
    } else if (!detail && this.tab === "usage") {
      if (data === "m" || data === "M") {
        this.usagePane = this.usagePane === "overview" ? "models" : "overview";
        this.bodyScroll = 0;
        this.bump();
      } else if (data === "1") void this.swapPeriod("1d");
      else if (data === "7") void this.swapPeriod("7d");
      else if (data === "3") void this.swapPeriod("30d");
      else if (data === "a" || data === "A") void this.swapPeriod("all");
      else if (data === "r" || data === "R") {
        const order: Period[] = ["7d", "30d", "all"];
        const idx = order.indexOf(this.data.period === "1d" ? "7d" : this.data.period);
        void this.swapPeriod(order[(idx + 1) % order.length]!);
      }
    } else if (!detail && (data === "r" || data === "R")) {
      if (this.tab === "quota") this.loadQuota();
      else this.reload();
    }
    return true;
  }

  /** Rows for the current tab (detail view wins while open). */
  private currentRows(): UsageRow[] {
    if (this.tab === "quota") return this.quotaData ? buildQuotaRows(this.quotaData) : [];
    if (this.tab === "sessions") return this.deps.getSessionsTab().rows;
    return this.usagePane === "models" ? this.data.modelRows : this.data.rows;
  }

  private switchTab(delta: number): void {
    const order: TabId[] = ["usage", "quota", "sessions"];
    const idx = order.indexOf(this.tab);
    const next = order[(idx + delta + order.length) % order.length]!;
    if (next === this.tab) return;
    this.tab = next;
    this.detailStack = [];
    this.bodyScroll = 0;
    this.snapSelected();
    if (next === "quota" && this.quotaData === null) this.loadQuota();
    this.bump();
  }

  private loadQuota(): void {
    const gen = ++this.quotaGen;
    this.quotaLoading = true;
    this.bump();
    void this.deps
      .loadQuota()
      .then((data) => {
        if (gen !== this.quotaGen) return;
        this.quotaData = data;
      })
      .catch(() => undefined)
      .finally(() => {
        if (gen === this.quotaGen) {
          this.quotaLoading = false;
          this.bump();
        }
      });
  }

  private move(rows: readonly UsageRow[], delta: number): void {
    const detail = this.activeDetail();
    const selected = detail ? detail.selected : this.selected;
    if (rows.length === 0) return;
    let idx = selected;
    for (let steps = 0; steps < rows.length; steps++) {
      idx = (idx + delta + rows.length) % rows.length;
      if (rows[idx]!.kind === "item") {
        if (detail) detail.selected = idx;
        else this.selected = idx;
        this.bump();
        return;
      }
    }
  }

  private openDrill(row: Extract<UsageRow, { kind: "item" }>): void {
    const rows = drillRows(this.deps.getFiles(), row.drill as DrillKind, row.key);
    const firstItem = rows.findIndex((entry) => entry.kind === "item");
    this.detailStack.push({ rows, selected: firstItem === -1 ? 0 : firstItem });
    this.bodyScroll = 0;
    this.bump();
  }

  private swapPeriod(period: Period): void {
    if (period === this.data.period) return;
    const gen = ++this.gen;
    this.reloading = true;
    this.bump();
    void this.deps
      .onPeriod(period)
      .then((data) => {
        if (gen !== this.gen) return;
        this.data = data;
        this.detailStack = [];
        this.bodyScroll = 0;
        this.snapSelected();
      })
      .catch(() => undefined)
      .finally(() => {
        if (gen === this.gen) {
          this.reloading = false;
          this.bump();
        }
      });
  }

  private swapScope(scope: UsageScope): void {
    if (!this.deps.onScope || scope === this.data.scope) return;
    const gen = ++this.gen;
    this.reloading = true;
    this.bump();
    void this.deps
      .onScope(scope)
      .then((data) => {
        if (gen !== this.gen) return;
        this.data = data;
        this.detailStack = [];
        this.bodyScroll = 0;
        this.snapSelected();
      })
      .catch(() => undefined)
      .finally(() => {
        if (gen === this.gen) {
          this.reloading = false;
          this.bump();
        }
      });
  }

  private reload(): void {
    const gen = ++this.gen;
    this.reloading = true;
    this.bump();
    void this.deps
      .reload()
      .then((data) => {
        if (gen !== this.gen) return;
        this.data = data;
      })
      .catch(() => undefined)
      .finally(() => {
        if (gen === this.gen) {
          this.reloading = false;
          this.bump();
        }
      });
  }

  private bump(): void {
    this.version++;
    this.tui.requestRender();
  }

  invalidate(): void {
    this.cachedWidth = -1;
    this.cachedRows = -1;
  }

  render(width: number): string[] {
    const termRows = this.tui.terminal?.rows ?? 24;
    if (width === this.cachedWidth && termRows === this.cachedRows && this.version === this.cachedVersion) {
      return this.cachedLines;
    }
    const lines = this.renderLines(width, termRows);
    this.cachedWidth = width;
    this.cachedRows = termRows;
    this.cachedVersion = this.version;
    this.cachedLines = lines;
    return lines;
  }

  private renderLines(width: number, termRows: number): string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    const padX = safeWidth >= 10 ? 1 : 0;
    const pad = " ".repeat(padX);
    const innerWidth = Math.max(1, safeWidth - padX * 2);

    const theme = this.theme;
    const fg = (color: ThemeColor, text: string) => theme.fg(color, text);
    const bold = (text: string) => theme.bold(text);
    const muted = (text: string) => fg("muted", text);
    const dim = (text: string) => fg("dim", text);
    const accent = (text: string) => fg("accent", text);
    const border = fg("borderMuted", "─".repeat(safeWidth));

    const detail = this.activeDetail();
    const headerLines: string[] = [this.renderTabs(bold, muted, dim, accent)];
    let subLeft = "";
    if (this.tab === "usage") {
      const overview = this.usagePane === "overview" ? bold(accent("Overview")) : muted("Overview");
      const models = this.usagePane === "models" ? bold(accent("Models")) : muted("Models");
      subLeft = `${overview}  ${models}`;
    } else if (this.tab === "quota") {
      subLeft = bold("Quota");
    } else {
      subLeft = bold("Sessions");
    }
    if (this.data.scope && this.tab !== "quota") {
      const scopeLabel = this.data.scope === "project" ? "Current project" : "All projects";
      const gap = innerWidth - visibleWidth(subLeft) - scopeLabel.length;
      headerLines.push(gap >= 2 ? `${subLeft}${" ".repeat(gap)}${muted(scopeLabel)}` : subLeft);
    } else {
      headerLines.push(subLeft);
    }

    const rows = detail ? detail.rows : this.currentRows();
    const activeSelected = detail ? detail.selected : this.selected;

    type RenderedEntry = { rowIndex: number; kind: UsageRow["kind"]; lines: string[] };
    const entries: RenderedEntry[] = [];
    let prev: UsageRow | undefined;
    let skipNext = false;
    let periodPillsShown = false;

    for (let i = 0; i < rows.length; i++) {
      if (skipNext) {
        skipNext = false;
        prev = rows[i];
        continue;
      }
      const row = rows[i]!;
      const block: string[] = [];
      if (row.kind === "section") {
        if (prev && prev.kind !== "section") block.push("");
        block.push(bold(row.label));
      } else if (row.kind === "limit") {
        block.push(...this.renderLimit(row, innerWidth, bold, muted, dim));
      } else if (row.kind === "quota") {
        block.push(...this.renderQuota(row, innerWidth, bold, muted, dim));
      } else if (row.kind === "heatmap") {
        if (prev) block.push("");
        block.push(...this.renderHeatmap(row, innerWidth, bold, muted, dim, accent));
      } else if (row.kind === "stats") {
        if (prev) block.push("");
        block.push(...this.renderStats(row, innerWidth, muted, accent));
      } else if (row.kind === "stepchart") {
        if (prev) block.push("");
        block.push(...this.renderStepChart(row, innerWidth, termRows, bold, muted, dim));
        if (!detail && this.tab === "usage" && this.usagePane === "models") {
          block.push("");
          block.push(...this.renderPeriodPills(innerWidth, bold, muted, dim, accent));
          periodPillsShown = true;
        }
      } else if (row.kind === "modelcard") {
        const next = rows[i + 1];
        if (next?.kind === "modelcard" && innerWidth >= 68) {
          block.push(...this.renderModelCardPair(row, next, innerWidth, bold, muted));
          skipNext = true;
        } else {
          block.push(...this.renderModelCard(row, innerWidth, bold, muted));
        }
      } else if (row.kind === "item") {
        block.push(...this.renderItem(row, i === activeSelected, innerWidth, bold, muted, dim, accent));
      } else if (row.kind === "info") {
        block.push(...wrapTextWithAnsi(muted(row.text), innerWidth));
      }
      entries.push({ rowIndex: i, kind: row.kind, lines: block });
      prev = row;
    }

    const trailingLines: string[] = [];
    if (!detail && this.tab === "usage" && !periodPillsShown) {
      trailingLines.push("");
      trailingLines.push(...this.renderPeriodPills(innerWidth, bold, muted, dim, accent));
    }
    if (rows.length === 0 && !(this.tab === "quota" && this.quotaLoading && this.quotaData === null)) {
      trailingLines.push(muted("No usage data."));
    }

    const footerLines: string[] = termRows <= 26 ? [] : [""];
    if (this.reloading || (this.tab === "quota" && this.quotaLoading)) {
      footerLines.push(muted("Refreshing…"));
    } else {
      footerLines.push(...this.renderHints(Boolean(detail), innerWidth, bold, muted, dim));
    }

    const itemEntries = entries.filter((entry) => entry.kind === "item");
    const nonItemLineCount =
      entries.reduce((sum, entry) => (entry.kind === "item" ? sum : sum + entry.lines.length), 0) +
      trailingLines.length;

    const maxTotalLines = Math.max(10, termRows - 2);
    // Reserve 2 lines for top and bottom borders.
    const availableBodyLines = Math.max(3, maxTotalLines - 2 - headerLines.length - footerLines.length);

    let visibleItemRange: { start: number; end: number; total: number; pos: number } | undefined;
    if (itemEntries.length > 0) {
      const availableForItems = availableBodyLines - nonItemLineCount;
      const itemHeight = Math.max(1, itemEntries[0]!.lines.length);
      if (itemEntries.length * itemHeight > availableForItems) {
        const maxVisibleItems = Math.max(2, Math.floor((availableForItems - 1) / itemHeight));
        const posRaw = itemEntries.findIndex((entry) => entry.rowIndex === activeSelected);
        const pos = posRaw === -1 ? 0 : posRaw;
        const start = Math.max(0, Math.min(pos - Math.floor(maxVisibleItems / 2), itemEntries.length - maxVisibleItems));
        const end = Math.min(itemEntries.length, start + maxVisibleItems);
        if (start > 0 || end < itemEntries.length) {
          visibleItemRange = { start, end, total: itemEntries.length, pos };
        }
      }
    }

    let bodyLines: string[] = [];
    let itemCursor = 0;
    for (const entry of entries) {
      if (entry.kind !== "item") {
        bodyLines.push(...entry.lines);
        continue;
      }
      const idx = itemCursor++;
      if (!visibleItemRange || (idx >= visibleItemRange.start && idx < visibleItemRange.end)) {
        bodyLines.push(...entry.lines);
      }
      if (visibleItemRange && idx === visibleItemRange.end - 1) {
        bodyLines.push(muted(`  (${visibleItemRange.pos + 1}/${visibleItemRange.total} · ↑↓ scroll)`));
      }
    }
    bodyLines.push(...trailingLines);

    if (bodyLines.length > availableBodyLines) {
      const windowHeight = Math.max(1, availableBodyLines - 1);
      const maxScroll = Math.max(0, bodyLines.length - windowHeight);
      this.bodyScroll = Math.max(0, Math.min(this.bodyScroll, maxScroll));
      bodyLines = [
        ...bodyLines.slice(this.bodyScroll, this.bodyScroll + windowHeight),
        muted(`  (↑↓ scroll · ${this.bodyScroll + 1}-${this.bodyScroll + windowHeight}/${bodyLines.length})`),
      ];
    } else {
      this.bodyScroll = 0;
    }

    const contentLines = [...headerLines, ...bodyLines, ...footerLines].map((line) =>
      truncateToWidth(`${pad}${line}`, safeWidth, "…"),
    );

    return [border, ...contentLines, border];
  }

  /** CC-style tab bar: `‹ Usage · Quota · Sessions ›`, active in accent. */
  private renderTabs(
    bold: (s: string) => string,
    muted: (s: string) => string,
    dim: (s: string) => string,
    accent: (s: string) => string,
  ): string {
    const labels = (Object.keys(TAB_LABELS) as TabId[]).map((id) =>
      id === this.tab ? bold(accent(TAB_LABELS[id])) : muted(TAB_LABELS[id]),
    );
    return `${dim("‹")} ${labels.join(dim(" · "))} ${dim("›")}`;
  }

  private renderHints(
    inDetail: boolean,
    innerWidth: number,
    bold: (s: string) => string,
    muted: (s: string) => string,
    dim: (s: string) => string,
  ): string[] {
    const sep = dim(" · ");
    const pair = (key: string, desc: string): string => `${bold(key)} ${muted(desc)}`;
    const parts: string[] = [pair("Esc", "to cancel")];
    if (inDetail) {
      parts.push(pair("Backspace", "back"));
    } else if (this.tab === "usage") {
      parts.push(pair("r", "to cycle dates"), pair("m", "models"));
      if (this.deps.onScope) parts.push(pair("p", "scope"));
    } else if (this.tab === "quota") {
      parts.push(pair("r", "to refresh"));
    } else {
      parts.push(pair("Enter", "details"));
      if (this.deps.onScope) parts.push(pair("p", "scope"));
    }
    return wrapTextWithAnsi(parts.join(sep), innerWidth);
  }

  private renderPeriodPills(
    innerWidth: number,
    bold: (s: string) => string,
    muted: (s: string) => string,
    dim: (s: string) => string,
    accent: (s: string) => string,
  ): string[] {
    const pills: { id: Period; label: string }[] = [
      { id: "1d", label: "Today" },
      { id: "7d", label: "Last 7 days" },
      { id: "30d", label: "Last 30 days" },
      { id: "all", label: "All time" },
    ];
    const line = pills
      .map((pill) => (pill.id === this.data.period ? bold(accent(pill.label)) : muted(pill.label)))
      .join(dim(" · "));
    return wrapTextWithAnsi(line, innerWidth);
  }

  private renderHeatmap(
    row: Extract<UsageRow, { kind: "heatmap" }>,
    innerWidth: number,
    bold: (s: string) => string,
    muted: (s: string) => string,
    dim: (s: string) => string,
    accent: (s: string) => string,
  ): string[] {
    const spaced = innerWidth >= 4 + 12 * 2;
    const cellWidth = spaced ? 2 : 1;
    const maxWeeks = Math.max(1, Math.min(row.weeks.length, Math.floor(Math.max(1, innerWidth - 4) / cellWidth)));
    const weeks = row.weeks.slice(row.weeks.length - maxWeeks);
    const grid = renderHeatmapLines(weeks);
    const colorGlyph = (ch: string): string => {
      if (ch === ".") return dim(ch);
      if (ch === "░") return muted(ch);
      if (ch === "▒") return this.theme.fg("warning", ch);
      if (ch === "▓") return accent(ch);
      if (ch === "█") return bold(accent(ch));
      return ch;
    };
    const headerCells = spaced
      ? [...grid.header.slice(4)].map((ch) => `${ch} `).join("").trimEnd()
      : grid.header.slice(4);
    const paintCells = (cells: string): string => {
      const glyphs = [...cells].map(colorGlyph);
      return spaced ? glyphs.join(" ") : glyphs.join("");
    };
    const legendGlyphs = [".", "░", "▒", "▓", "█"].map(colorGlyph).join(" ");
    return [
      muted(`${grid.header.slice(0, 4)}${headerCells}`),
      ...grid.rows.map((line) => `${muted(line.slice(0, 4))}${paintCells(line.slice(4))}`),
      `${muted("Less")} ${legendGlyphs} ${muted("More")}`,
    ];
  }

  private renderStats(
    row: Extract<UsageRow, { kind: "stats" }>,
    innerWidth: number,
    muted: (s: string) => string,
    accent: (s: string) => string,
  ): string[] {
    const formatEntry = (entry: { label: string; value: string }): string =>
      `${muted(`${entry.label}:`)} ${accent(entry.value)}`;

    if (innerWidth < 60) {
      return row.entries.map((entry) => truncateToWidth(formatEntry(entry), innerWidth, "…"));
    }

    const colWidth = Math.min(44, Math.floor((innerWidth - 2) / 2));
    const rightWidth = Math.max(1, innerWidth - colWidth - 2);
    const lines: string[] = [];
    for (let i = 0; i < row.entries.length; i += 2) {
      const left = row.entries[i]!;
      const right = row.entries[i + 1];
      if (!right) {
        lines.push(truncateToWidth(formatEntry(left), innerWidth, "…"));
        continue;
      }
      const leftText = truncateToWidth(formatEntry(left), colWidth, "…", true);
      const rightText = truncateToWidth(formatEntry(right), rightWidth, "…");
      lines.push(`${leftText}  ${rightText}`);
    }
    return lines;
  }

  private renderStepChart(
    row: Extract<UsageRow, { kind: "stepchart" }>,
    innerWidth: number,
    termRows: number,
    bold: (s: string) => string,
    muted: (s: string) => string,
    dim: (s: string) => string,
  ): string[] {
    const height = termRows <= 26 ? 5 : 8;
    const roughMax = Math.max(1, ...row.series.flatMap((item) => item.values));
    const roughAxisWidth = Math.max(
      ...yAxisLabels(roughMax, height).map((label) => visibleWidth(label)),
      formatTokens(0).length,
      3,
    );
    const initialChartWidth = Math.max(1, Math.floor(innerWidth) - roughAxisWidth - 3);
    const initialStart = Math.max(0, row.dates.length - initialChartWidth);
    const sliceWindow = (start: number): { dates: string[]; rawSeries: number[][] } => {
      const dates = row.dates.slice(start);
      const rawSeries = row.series.map((item) => {
        const values = item.values.slice(Math.max(0, item.values.length - dates.length));
        const padding = Array<number>(Math.max(0, dates.length - values.length)).fill(0);
        return [...padding, ...values];
      });
      return { dates, rawSeries };
    };

    let { dates, rawSeries } = sliceWindow(initialStart);
    let max = Math.max(1, ...rawSeries.flatMap((vals) => vals));
    let axis = yAxisLabels(max, height);
    let axisWidth = Math.max(...axis.map((label) => visibleWidth(label)), formatTokens(0).length, 3);
    const chartWidth = Math.max(1, Math.floor(innerWidth) - axisWidth - 3);
    if (chartWidth > initialChartWidth) {
      ({ dates, rawSeries } = sliceWindow(Math.max(0, row.dates.length - chartWidth)));
      max = Math.max(1, ...rawSeries.flatMap((vals) => vals));
      axis = yAxisLabels(max, height);
      axisWidth = Math.max(...axis.map((label) => visibleWidth(label)), formatTokens(0).length, 3);
    }

    const columnsPerDay = chartColumnsPerDay(dates.length, chartWidth);
    const series = rawSeries.map((vals) => widenSeries(vals, columnsPerDay));
    const chart = renderOutlineChart(series, height);
    const plotWidth = Math.max(1, visibleWidth(chart.lines[0] ?? ""));
    const colorOf = (index: number, text: string): string => this.theme.fg(seriesColorAt(index), text);
    const paint = (line: string, owners: readonly number[]): string => {
      let out = "";
      for (let i = 0; i < line.length; i++) {
        const ch = line[i]!;
        if (ch === " ") {
          out += ch;
          continue;
        }
        out += colorOf(owners[i] ?? 0, ch);
      }
      return out;
    };

    const lines = [bold(row.title)];
    for (let i = 0; i < chart.lines.length; i++) {
      const tick = (axis[i] ?? "").padStart(axisWidth);
      lines.push(`${muted(tick)} ${dim("┤")} ${paint(chart.lines[i]!, chart.owner[i]!)}`);
    }
    const axisLine = dim("└") + dim("─".repeat(plotWidth + 1));
    lines.push(`${muted(String(0).padStart(axisWidth))} ${axisLine}`);
    lines.push(`${" ".repeat(axisWidth + 3)}${muted(xAxisDateLine(dates, plotWidth))}`);
    const legend = row.series
      .map((item) => colorOf(item.color, `● ${item.label}`))
      .join(dim(" · "));
    lines.push(...wrapTextWithAnsi(legend, innerWidth));
    return lines;
  }

  private renderModelCard(
    row: Extract<UsageRow, { kind: "modelcard" }>,
    innerWidth: number,
    bold: (s: string) => string,
    muted: (s: string) => string,
  ): string[] {
    const dot = this.theme.fg(seriesColorAt(row.color), "●");
    return [
      truncateToWidth(`${dot} ${bold(row.label)} ${muted(`(${row.percent})`)}`, innerWidth, "…"),
      truncateToWidth(`  ${muted(row.detail)}`, innerWidth, "…"),
    ];
  }

  private renderModelCardPair(
    left: Extract<UsageRow, { kind: "modelcard" }>,
    right: Extract<UsageRow, { kind: "modelcard" }>,
    innerWidth: number,
    bold: (s: string) => string,
    muted: (s: string) => string,
  ): string[] {
    const colWidth = Math.floor((innerWidth - 2) / 2);
    const rightWidth = Math.max(1, innerWidth - colWidth - 2);
    const leftTitle = truncateToWidth(
      `${this.theme.fg(seriesColorAt(left.color), "●")} ${bold(left.label)} ${muted(`(${left.percent})`)}`,
      colWidth,
      "…",
      true,
    );
    const rightTitle = truncateToWidth(
      `${this.theme.fg(seriesColorAt(right.color), "●")} ${bold(right.label)} ${muted(`(${right.percent})`)}`,
      rightWidth,
      "…",
    );
    const leftDetail = truncateToWidth(`  ${muted(left.detail)}`, colWidth, "…", true);
    const rightDetail = truncateToWidth(`  ${muted(right.detail)}`, rightWidth, "…");
    return [`${leftTitle}  ${rightTitle}`, `${leftDetail}  ${rightDetail}`];
  }

  private renderLimit(
    row: Extract<UsageRow, { kind: "limit" }>,
    innerWidth: number,
    bold: (s: string) => string,
    muted: (s: string) => string,
    dim: (s: string) => string,
  ): string[] {
    return this.renderQuotaBar(row.title, row.percent, `${row.usedText} · ${row.resetText}`, innerWidth, bold, muted, dim);
  }

  private renderQuota(
    row: Extract<UsageRow, { kind: "quota" }>,
    innerWidth: number,
    bold: (s: string) => string,
    muted: (s: string) => string,
    dim: (s: string) => string,
  ): string[] {
    const exactPrefix = `${row.percent}% used`;
    let extra: string;
    if (row.usedText === exactPrefix) {
      extra = row.resetText;
    } else if (row.usedText.startsWith(`${exactPrefix} · `)) {
      const remainder = row.usedText.slice(exactPrefix.length + 3);
      extra = `${remainder} · ${row.resetText}`;
    } else {
      extra = `${row.usedText} · ${row.resetText}`;
    }
    return this.renderQuotaBar(row.title, row.percent, extra, innerWidth, bold, muted, dim);
  }

  private renderQuotaBar(
    title: string,
    percent: number,
    detail: string,
    innerWidth: number,
    bold: (s: string) => string,
    muted: (s: string) => string,
    dim: (s: string) => string,
  ): string[] {
    const barColor: ThemeColor = percent >= 95 ? "error" : percent >= 80 ? "warning" : "accent";
    const pct = muted(`${percent}%`);
    const header = truncateToWidth(`${bold(title)}  ${pct}`, innerWidth, "…");
    const detailWidth = visibleWidth(detail);

    if (innerWidth >= detailWidth + 14) {
      const meterWidth = Math.min(56, Math.max(12, innerWidth - detailWidth - 2));
      const { filled, empty } = meterSegments(percent / 100, meterWidth);
      const meter = `${this.theme.fg(barColor, "█".repeat(filled))}${dim("─".repeat(empty))}`;
      return [header, `${meter}  ${muted(detail)}`];
    }

    const meterWidth = Math.min(56, Math.max(8, innerWidth));
    const { filled, empty } = meterSegments(percent / 100, meterWidth);
    const meter = `${this.theme.fg(barColor, "█".repeat(filled))}${dim("─".repeat(empty))}`;
    return [header, meter, ...wrapTextWithAnsi(muted(detail), innerWidth)];
  }

  private renderItem(
    row: Extract<UsageRow, { kind: "item" }>,
    selected: boolean,
    innerWidth: number,
    bold: (s: string) => string,
    muted: (s: string) => string,
    dim: (s: string) => string,
    accent: (s: string) => string,
  ): string[] {
    const mark = selected ? accent("› ") : "  ";
    const displayLabel = formatItemLabel(row.label);
    const layout = getUsageRowLayout(innerWidth, 2);

    if (layout.mode !== "stacked") {
      const labelText = truncateToWidth(displayLabel, layout.labelWidth, "…", true);
      const styledLabel = selected ? bold(labelText) : labelText;
      const { filled, empty } = meterSegments(row.ratio, layout.barWidth);
      const bar = `${accent("█".repeat(filled))}${dim("─".repeat(empty))}`;
      const dateMatch = displayLabel !== row.label ? row.label.match(/^(\d{4}-\d{2}-\d{2})T/) : null;
      const rawDetail =
        dateMatch && row.detail.startsWith(`${dateMatch[1]} · `)
          ? row.detail.slice(13)
          : row.detail;
      const detailClipped = truncateToWidth(rawDetail, layout.detailWidth, "…");
      const detailPad = " ".repeat(Math.max(0, layout.detailWidth - visibleWidth(detailClipped)));
      const detailText = `${detailPad}${muted(detailClipped)}`;
      return [`${mark}${styledLabel}${" ".repeat(layout.labelGap)}${bar}${" ".repeat(layout.gap)}${detailText}`];
    }

    const title = selected ? bold(displayLabel) : displayLabel;
    return [
      truncateToWidth(`${mark}${title}`, innerWidth, "…"),
      truncateToWidth(`  ${muted(row.detail)}`, innerWidth, "…"),
    ];
  }
}
