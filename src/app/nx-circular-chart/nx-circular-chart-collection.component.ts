import {
  AfterViewInit,
  ChangeDetectorRef,
  Component,
  ElementRef,
  EventEmitter,
  Input,
  OnChanges,
  OnDestroy,
  Output,
  SimpleChanges,
  ViewChild
} from "@angular/core";
import { buildCircularChartConfigs, collectionChartSize, visibleCircularChartCount } from "./services/parent-circular-chart-config-transform";
import { NxCircularChartConfigService } from "./services/nx-circular-chart-config.service";
import {
  CIRCULAR_CHART_SIZE_SPECS,
  CircularChartConfig,
  CircularChartSelectionEvent,
  CircularChartSize,
  DEFAULT_SERIES_PALETTE,
  parseSeriesPalette,
  RawCircularChartCollectionNode,
  SeriesPaletteEntry,
  TrendNode
} from "./model/nx-circular-chart-model";
import { MarkerShape } from "../nx-map-common/nx-map-common.model";

// A card's height beyond its chart box: 6px padding + 1px border on each
// side (nx-circular-chart.component.scss's .nx-circular-chart-card) plus
// the 3px Syncfusion renders past its own height attribute.
const CARD_CHROME_PX = 17;
// Never shrink a chart below this, however little height is left.
const MIN_FIT_BOX_PX = 80;

// `columns`/`rows` inputs: a whole number >= 1 (numeric strings included,
// fractions rounded down), else `fallback`.
function toPositiveInt(value: number | string | null | undefined, fallback: number): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

// Iterates NxCircularChartComponent — one <app-nx-circular-chart> per circular chart buildCircularChartConfigs()
// resolves from the two inputs below, purely off its own returned length,
// not a fixed count.
//
// Deliberately two SEPARATE inputs, not one pre-merged config: `rawConfig`
// (the upstream widget payload — which circularCharts exist, their names/ordering)
// and `trendResponse` (the live values to fill them with) come from
// different places on a real host and change on different schedules — the
// widget config rarely changes, the trend data does, often on its own
// refresh timer. ngOnChanges() below re-runs buildCircularChartConfigs() whenever
// EITHER changes, so a host can push a fresh trendResponse on its own
// interval without touching rawConfig at all, or vice versa.
//
// Owns the one thing that only makes sense collection-wide: which circular chart is
// currently selected, and turning a click into a CircularChartSelectionEvent (the
// clicked circular chart's own sub-layer id(s), plus every circular chart's id(s) in this
// collection — see CircularChartSelectionEvent's own comment). NxCircularChartComponent
// itself has no idea any of this exists.
@Component({
  selector: "app-nx-circular-chart-collection",
  templateUrl: "./nx-circular-chart-collection.component.html",
  styleUrls: ["./nx-circular-chart-collection.component.scss"]
})
export class NxCircularChartCollectionComponent implements OnChanges, AfterViewInit, OnDestroy {
  // The upstream widget payload's own collection node (ComponentType 7121,
  // COMPONENT_NXCIRCULAR_COLLECTION) — see parent-circular-chart-config-transform.ts
  // for the exact shape this reads. No bundled default (same reasoning as
  // NxMapDemoComponent.parentConfig) — the host supplies its own.
  @Input() rawConfig?: RawCircularChartCollectionNode;

  // The trend API's own response, matched against rawConfig's own
  // Configuration[] entries by name — see buildCircularChartConfigs()'s own comment
  // for the exact join rules. Undefined/omitted renders every circular chart with no
  // data (the existing empty-ring state), same as a rawConfig with no
  // matching trend at all. IGNORED whenever rawConfig.ApiUrl is set (see
  // ngOnChanges()) — that mode fetches its own trend response instead.
  @Input() trendResponse?: TrendNode[];

  // Grid column count — the template binds this straight onto
  // .nx-circular-chart-grid's own grid-template-columns (see the template
  // and nx-circular-chart-collection.component.scss's own comment on why
  // the SCSS rule itself no longer hardcodes a column count). The host
  // picks the real count — MapDashboardComponent's own circularChartColumns
  // (config-driven) and TrendDashboardComponent's own hardcoded
  // [columns]="6" both do so at the call site; this component only falls
  // back to 1 (see below) so a missing/invalid value can't produce broken
  // CSS. It doesn't derive a count from circularCharts.length — that count
  // isn't known yet during loading, when skeletonItems already need a
  // column count.
  //
  // Setter coerces to a real number — accepts `number | string` because a
  // host binding this straight off its own raw config (e.g. GridColumn,
  // arriving as "1" from a real upstream payload — see
  // RawCircularChartCollectionNode.GridColumn's own comment) can hand this
  // a STRING even though the type here says `number`. Angular's own
  // template type-checking doesn't catch that mismatch for a plain
  // property binding, and TypeScript's `+`/Math.min() on a number mixed
  // with a string silently does the WRONG thing instead of throwing
  // (string concatenation, e.g. `0 + "1"` -> `"01"`, then Math.min coerces
  // THAT back to a number) — confirmed live in a real host integration:
  // columnOffsets()'s own `offset + this.columns` step produced wrong
  // stops (3 dots instead of the expected 5 for columns=1, count=5) purely
  // because `this.columns` was still a string at that point, not because
  // the math itself was wrong. This demo's own MapDashboardComponent never
  // hit this — it already runs GridColumn through toPositiveInt() before
  // binding — but nothing forced every other host to do the same, so this
  // component now guarantees it itself.
  //
  // Anything that isn't a positive number (null, undefined, 0, "", "abc",
  // negative) falls back to 1 — one full-width card per row, the same
  // default MapDashboardComponent uses when GridColumn is unset. Bound as
  // repeat(columns, ...) in the template, where 0/NaN is invalid CSS.
  @Input()
  set columns(value: number | string | null | undefined) {
    this._columns = toPositiveInt(value, 1);
  }
  get columns(): number {
    return this._columns;
  }
  private _columns = 1;

  // Rows per COLUMN of the sliding carousel below (not a total row count
  // across every circular chart) — paired with `columns` (how many of
  // those columns are visible at once). Defaults to 0, meaning
  // UNLIMITED/no carousel — the existing behavior every host before this
  // had (MapDashboardComponent's own sidebar, columns=2 and no `rows` at
  // all, still just CSS-grid-wraps every circularChart across as many rows
  // as it needs, no cap, no track/dots markup at all — see the template's
  // own *ngIf splitting the two). A host opts INTO the carousel by setting
  // this to something > 0 (e.g. TrendDashboardComponent's own rows=1,
  // columns=6 — a single-row strip that slides one card at a time once a
  // 7th arrives).
  //
  // Same string/number coercion as `columns` above, same reasoning
  // (RawCircularChartCollectionNode.GridRow has the identical
  // string-from-a-real-payload shape).
  //
  // Anything that isn't a positive number (null, undefined, 0, "", "abc",
  // negative) is 0, the plain grid — previously undefined/"abc" became NaN,
  // which matched neither the rows > 0 nor the rows <= 0 branch in the
  // template, so no charts rendered at all.
  @Input()
  set rows(value: number | string | null | undefined) {
    this._rows = toPositiveInt(value, 0);
  }
  get rows(): number {
    return this._rows;
  }
  private _rows = 0;

  // The logged-in user's display name — passed straight down to the
  // comments popup, where it auto-fills Reported By (see
  // NxCircularChartCommentsComponent.currentUser).
  @Input() currentUser?: string | null;

  @Output() sublayersSelected = new EventEmitter<CircularChartSelectionEvent>();

  circularCharts: CircularChartConfig[] = [];

  // Bound as the *ngFor trackBy in the template — applyConfigs() below
  // rebuilds `circularCharts` as a brand-new array of brand-new objects on
  // EVERY trendResponse refresh (buildCircularChartConfigs() never reuses a
  // previous run's references), so without this Angular's default
  // identity-based diffing sees every entry as removed+added on every
  // refresh, destroying and recreating every <app-nx-circular-chart> (and
  // so every real chart's <ejs-accumulationchart> DOM element) even when
  // that specific chart's own data hasn't changed at all. Confirmed live as
  // the cause of `TooltipExtComponent._toggleVisibility`/`_handleMouseLeave`
  // console errors on hover: a refresh landing mid-hover tears down the
  // chart element a still-pending Syncfusion tooltip timer later tries to
  // read from. Keying by `id` (stable per chart — see
  // parent-circular-chart-config-transform.ts's own `id` comment) instead
  // lets Angular match old/new entries and update the existing component's
  // @Input()s in place, same as any other trackBy.
  trackByCircularChartId = (_index: number, circularChart: CircularChartConfig): string => circularChart.id;
  // How many COLUMNS the track has scrolled past — 0 = showing the first
  // `columns` columns. Reset to 0 whenever circularCharts is rebuilt
  // (applyConfigs()) so a host pushing fresh data/config never leaves the
  // viewer scrolled past the end of a new (possibly shorter) list.
  currentColumnOffset = 0;

  // Items are laid out COLUMN-major (grid-auto-flow: column in the
  // template — column 0 holds items [0..rows), column 1 holds
  // [rows..2*rows), etc.), so a "column" here really means "one more
  // group of up to `rows` cards" — reported live this reads far more like
  // continuous horizontal scrolling than the earlier row-major
  // full-page-at-a-time pagination did, since sliding by one column moves
  // the SAME already-visible cards over by one slot instead of swapping
  // the entire grid's contents out for a whole new set. Floored at 1 so a
  // circularCharts.length of 0 (nothing to show — the template's own outer
  // *ngIf already guards this whole branch on circularCharts.length
  // anyway) still returns a working, non-Infinity column count.
  get totalColumns(): number {
    return Math.max(1, Math.ceil(this.circularCharts.length / Math.max(1, this.rows)));
  }

  // How far the track can scroll — 0 when everything already fits within
  // `columns` visible columns (totalColumns <= columns), same "no
  // scrolling needed" case the dots below also key off to stay hidden.
  // Also 0 whenever rows <= 0 (the plain-grid, no-carousel case — see that
  // Input's own comment) REGARDLESS of totalColumns/columns: totalColumns
  // itself keeps returning a real (often > 1) count even outside carousel
  // mode (Math.max(1, this.rows) above floors rows=0 to 1, it doesn't
  // special-case "no carousel" at all), so without this guard the
  // pagination dots' own `*ngIf="maxColumnOffset > 0"` rendered a full set
  // of dots underneath the plain wrapping grid too — confirmed live with
  // MapDashboardComponent's own single-column fallback (columns=1, rows=0)
  // and 7 charts: totalColumns came out to 7, maxColumnOffset to 6, i.e.
  // six dots controlling a carousel that was never actually on screen.
  get maxColumnOffset(): number {
    return this.rows > 0 ? Math.max(0, this.totalColumns - this.columns) : 0;
  }

  // One dot per PAGE, not per possible scroll position — product decision
  // (confirmed live): with columns=4 and 6 charts, 3 dots stepping one
  // card at a time read as too many/too fine-grained; what's wanted is
  // "how many more clicks to see everything", i.e. ceil(remaining /
  // columns) dots, each jumping a full `columns` at once EXCEPT the last,
  // which only jumps whatever's actually left — so the final page never
  // overshoots past the end into empty/repeated space. Values, not
  // sequential indices (0, columns, 2*columns, ..., maxColumnOffset) — the
  // template's own *ngFor already passes each entry's VALUE straight to
  // goToColumn() (see its own comment), so this only ever needed to
  // produce the right STOPS, never a specific index shape.
  //
  // The track itself still slides via the same CSS transform/transition
  // as before (trackTranslatePercent below, unchanged) — only WHICH
  // offsets get a dot changed here, not how moving between two offsets
  // looks. That distinction matters: this class's own currentColumnOffset
  // comment documents an earlier product decision AWAY from page-at-a-time
  // pagination, specifically because swapping the grid's entire visible
  // contents at once read as items "vanishing" rather than sliding out of
  // view — this still doesn't do that; a page-sized JUMP still animates as
  // one continuous slide across however many columns it crosses, it just
  // no longer stops at every single intermediate column along the way.
  get columnOffsets(): number[] {
    const offsets = [0];
    let offset = 0;
    while (offset < this.maxColumnOffset) {
      offset = Math.min(offset + this.columns, this.maxColumnOffset);
      offsets.push(offset);
    }
    return offsets;
  }

  // The track's own CSS transform (bound inline by the template) — percent
  // is relative to the TRACK's own box, not the viewport (that's just how
  // CSS translateX(%) works), so this only needs totalColumns, not the
  // viewport's own width in px: sliding past `currentColumnOffset` of
  // `totalColumns` equal-width columns is -currentColumnOffset/totalColumns
  // of the track's own full width, regardless of how many of those columns
  // are actually visible at once (that's what the viewport's own
  // overflow:hidden + the track's own width — set from totalColumns/columns
  // in the template — take care of instead).
  get trackTranslatePercent(): number {
    return -(this.currentColumnOffset / this.totalColumns) * 100;
  }

  // Bound directly from the template's own dot buttons (click) — no bounds
  // check needed beyond what columnOffsets already guarantees (every dot's
  // own VALUE is already <= maxColumnOffset, since that's exactly what
  // columnOffsets was built from).
  goToColumn(offset: number): void {
    this.currentColumnOffset = offset;
  }
  // `shape` drives which .nx-circular-chart-swatch--* CSS rule the legend
  // renders (see SeriesPaletteEntry's own comment on why this echoes a
  // map marker's shape without any real dependency on nx-map) — always a
  // real MarkerShape by the time it lands here, never the raw
  // possibly-unrecognized config value (resolveSeriesPalette() below/
  // toSwatchShape() already normalize it).
  legendItems: { label: string; color: string; shape: MarkerShape; imageUrl?: string | null }[] = [];
  // rawConfig.SeriesPalette (parsed via parseSeriesPalette() — see its own
  // comment, it arrives as a JSON-encoded string on a real upstream config)
  // when non-empty, else DEFAULT_SERIES_PALETTE — see SeriesPaletteEntry's
  // own comment. Resolved once per applyConfigs() (not
  // read inline at every use) so the legend and every child circular
  // chart's own [palette] binding always agree on the exact same array.
  seriesPalette: SeriesPaletteEntry[] = DEFAULT_SERIES_PALETTE;
  selectedId: string | null = null;

  // rawConfig.ShowLegend read straight through (no separate stored field —
  // there's nothing to resolve/merge, unlike seriesPalette) — only an
  // explicit `false` hides the legend section entirely (see the template's
  // own *ngIf), absent/null keeps the existing always-shown behavior.
  get showLegend(): boolean {
    return this.rawConfig?.ShowLegend !== false;
  }

  // rawConfig.Theme, trimmed — empty/whitespace-only treated the same as
  // absent (no class appended, no themed panel chrome). The template
  // appends this verbatim onto the panel's own class list via [ngClass] —
  // see .nx-circular-chart-panel.elevated (nx-circular-chart-collection.component.scss)
  // for the one value ("elevated") that currently maps to any actual CSS;
  // any other string is a no-op class today, same as none at all.
  get theme(): string | null {
    return this.rawConfig?.Theme?.trim() || null;
  }

  // Drives both the header's own year <select> (see the template) and, via
  // [year] on <app-nx-circular-chart-comments>, that child's own history
  // grid fetch — see NxCircularChartCommentsComponent's own ngOnChanges.
  // Defaults to the current year, same "today, unless the user picks
  // otherwise" default that component's own defaultDateFor() uses.
  selectedYear: number = new Date().getFullYear();

  // Current year down to 5 years back (6 entries) — computed off
  // new Date() at getter-call time rather than cached once, since this
  // only ever needs to be accurate across an actual year rollover (a
  // vanishingly rare edge case for a component instance to stay mounted
  // through), not on every change-detection pass.
  get years(): number[] {
    const currentYear = new Date().getFullYear();
    return Array.from({ length: 6 }, (_, i) => currentYear - i);
  }

  // Single switch for the header's own year <mat-select> + "+" button
  // (NxCircularChartCommentsComponent) together — see
  // RawCircularChartCollectionNode.ShowComments' own comment. Deliberately
  // `=== true`, not `!== false` (compare showLegend's own comment, the
  // opposite default): this feature is new and per-host opt-in, so an
  // existing config that predates ShowComments entirely (absent/null,
  // same as a config that just never turns it on) keeps rendering exactly
  // as it did before this existed — no dropdown, no + button — rather
  // than a config upgrade silently turning on UI nobody asked for.
  get showComments(): boolean {
    return this.rawConfig?.ShowComments === true;
  }

  // Re-runs the SAME ApiUrl trend fetch ngOnChanges() already uses on
  // load/rawConfig change — a year switch is meant to reload the charts
  // for that year, the same "existing circular chart load API" a real
  // host already has, just re-triggered here with a year param appended
  // (?year=..., a convention only — this demo's own static mock JSON
  // behind ApiUrl doesn't actually filter by it server-side, same
  // limitation NxCircularChartCommentsService's own mock has; a real
  // host's ApiUrl endpoint is what would honor it). No-op when there's no
  // ApiUrl to begin with (a trendResponse-only host has nothing live to
  // re-fetch here — see ngOnChanges()'s own comment on that fallback).
  // number | string — mat-select's (selectionChange) emits the real bound
  // value (already a number, since `years` is number[]); Number() below
  // is a no-op for that case but keeps this safe if some other caller
  // ever passes a raw DOM string instead.
  onYearChange(year: number | string): void {
    this.selectedYear = Number(year);
    if (this.rawConfig?.ApiUrl) {
      this.fetchTrendData(`${this.rawConfig.ApiUrl}?year=${this.selectedYear}`);
    }
  }

  // The Spec dropdown inside NxCircularChartCommentsComponent's own Add
  // dialog — deliberately reads circularCharts (already Hide-filtered and
  // Order-sorted, see buildCircularChartConfigs()) rather than
  // rawConfig?.Configuration directly, so a chart hidden from the
  // collection itself can never show up as a selectable Spec either.
  // The same array until circularCharts changes: the Spec dropdown is a
  // Syncfusion dropdown now (host's <nibras-dropdown-list>), and a new
  // array on every change detection would rebind its list each time.
  get specOptions(): string[] {
    if (this.specOptionsFor !== this.circularCharts) {
      this.specOptionsFor = this.circularCharts;
      this.specOptionsCache = this.circularCharts.map(c => c.label);
    }
    return this.specOptionsCache;
  }
  private specOptionsFor: unknown = null;
  private specOptionsCache: string[] = [];

  // Set only when rawConfig.ApiUrl's own fetch errors — distinct from
  // circularCharts just coming back empty (a real "no data yet" response),
  // see the template's own comment for the two different messages this
  // drives.
  fetchFailed = false;

  // True only while an ApiUrl fetch is actually in flight — the
  // trendResponse @Input path is synchronous (no network round trip), so
  // this never applies there. Drives the template's loader in place of the
  // "No data available." message, which otherwise flashes on every ApiUrl
  // fetch (rawConfig set, response not back yet) even though real data is
  // on its way — same "don't show empty for a genuinely still-loading
  // state" rule fetchFailed follows for a genuinely failed one.
  loading = false;

  // How many skeleton placeholder cards to render while `loading` is true —
  // one entry per index, just so *ngFor has something to iterate (the
  // template never reads the value itself). Derived from rawConfig (see
  // visibleCircularChartCount()'s own comment) once per ngOnChanges rather
  // than as a getter re-run on every change-detection pass.
  skeletonItems: number[] = [];

  // The skeleton shows while an ApiUrl fetch runs AND before the host has
  // passed any rawConfig at all — a host loading the config itself would
  // otherwise leave a blank panel until it arrives (seen in production,
  // where that wait is seconds and the ApiUrl fetch itself too quick for
  // its own skeleton to be seen). The host has to render the component
  // while it waits (rawConfig null), not *ngIf it in afterwards.
  get showSkeleton(): boolean {
    return this.loading || !this.rawConfig;
  }

  // The cards to draw: the configured count while fetching; before any
  // config, one full screen of them — `columns` x `rows` (one row with the
  // plain grid, rows <= 0). Same array kept while the count is unchanged.
  get skeletonCards(): number[] {
    if (this.rawConfig) {
      return this.skeletonItems;
    }
    const count = this.columns * Math.max(this.rows, 1);
    if (this.placeholderItems.length !== count) {
      this.placeholderItems = Array.from({ length: count }, (_, i) => i);
    }
    return this.placeholderItems;
  }
  private placeholderItems: number[] = [];

  // Skeleton cards match the collection's ChartSize (a chart's own override
  // isn't known until its config is built), so the grid doesn't jump in
  // height when the real cards replace them.
  get skeletonBoxPx(): number {
    return CIRCULAR_CHART_SIZE_SPECS[collectionChartSize(this.rawConfig) ?? CircularChartSize.Small].boxPx;
  }

  // Bumped on every ngOnChanges run and captured per in-flight ApiUrl fetch
  // so a stale response from a superseded rawConfig can't overwrite a
  // newer one that resolved first.
  private requestToken = 0;

  // Caps skeletonItems to `rows` worth of `columns`-wide rows — the
  // loading skeleton's own template (see its *ngIf="loading" block) is
  // ALWAYS the plain row-major .nx-circular-chart-grid (grid-template-
  // columns only, ordinary wrapping, grid-auto-flow left at its row-major
  // default), never the column-major carousel/viewport the real, loaded
  // content switches to for rows > 0 (see that Input's own comment). With
  // the full totalCount rendered uncapped, that plain wrap produced
  // ceil(totalCount / columns) rows regardless of `rows` — confirmed live:
  // rows=2, columns=3, 7 configured charts wrapped to 3 skeleton rows, one
  // more than configured. Capping at columns*rows here (rows > 0 only —
  // rows <= 0 means unlimited/no cap, same as the real plain-grid content
  // ends up showing every item anyway) makes that same row-major wrap
  // naturally land on exactly `rows` full rows instead, with no need to
  // duplicate the real carousel's column-major/viewport machinery just for
  // a temporary, non-interactive loading placeholder.
  private skeletonCount(totalCount: number): number {
    return this.rows > 0 ? Math.min(totalCount, this.columns * this.rows) : totalCount;
  }

  // Tallest chart box each card may use so `rows` rows of cards still fit
  // the panel's height (passed to every card's [maxBoxPx]). Only the
  // carousel (rows > 0) needs it: its viewport clips anything taller —
  // that cut off the bottom of Extra Large cards on the half-height Trend
  // page. The plain grid (rows <= 0) scrolls instead, so it stays null.
  maxBoxPx: number | null = null;

  @ViewChild("panelEl", { static: true }) private panelEl!: ElementRef<HTMLElement>;
  private panelResizeObserver?: ResizeObserver;
  private fitTimer?: ReturnType<typeof setTimeout>;
  private defaultSelectTimer?: ReturnType<typeof setTimeout>;

  constructor(private configService: NxCircularChartConfigService, private cdr: ChangeDetectorRef) {}

  ngAfterViewInit(): void {
    this.panelResizeObserver = new ResizeObserver(() => this.scheduleFit());
    this.panelResizeObserver.observe(this.panelEl.nativeElement);
  }

  ngOnDestroy(): void {
    this.panelResizeObserver?.disconnect();
    if (this.fitTimer !== undefined) {
      clearTimeout(this.fitTimer);
    }
    if (this.defaultSelectTimer !== undefined) {
      clearTimeout(this.defaultSelectTimer);
    }
  }

  // After the panel resizes or new cards render — measured on the next tick
  // so the pagination dots/legend below the carousel are already laid out.
  private scheduleFit(): void {
    if (this.fitTimer !== undefined) {
      clearTimeout(this.fitTimer);
    }
    this.fitTimer = setTimeout(() => {
      this.fitTimer = undefined;
      const next = this.measureMaxBoxPx();
      if (next !== this.maxBoxPx) {
        this.maxBoxPx = next;
        this.cdr.detectChanges();
      }
    }, 0);
  }

  // The cap only applies while it's actually needed:
  //  - Uncapped: cap only if the cards are being clipped right now (the
  //    track is taller than the viewport). A host whose panel has no fixed
  //    height grows with its cards, so they're never clipped and never
  //    capped. Measuring "available" height there would just read back the
  //    cards' own current height — and capping to a reading taken while
  //    charts were still rendering froze them small for good (seen in a
  //    host integration: every size stuck at a ~146px box).
  //  - Capped: recompute the fitting size, and drop the cap altogether once
  //    the biggest configured size fits again.
  private measureMaxBoxPx(): number | null {
    const viewport = this.panelEl?.nativeElement.querySelector<HTMLElement>(".nx-circular-chart-viewport");
    const track = viewport?.firstElementChild as HTMLElement | null | undefined;
    if (!viewport || !track || this.rows <= 0) {
      return null;
    }
    if (this.maxBoxPx === null) {
      const style = getComputedStyle(viewport);
      const innerHeight = viewport.clientHeight - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0);
      if (track.getBoundingClientRect().height <= innerHeight + 1) {
        return null;
      }
    }
    const fit = this.fittingBoxPx(viewport, track);
    const largestBoxPx = Math.max(
      ...this.circularCharts.map(c => CIRCULAR_CHART_SIZE_SPECS[c.size ?? CircularChartSize.Small].boxPx),
      CIRCULAR_CHART_SIZE_SPECS[CircularChartSize.Small].boxPx
    );
    return fit >= largestBoxPx ? null : fit;
  }

  // The panel's content height, minus what sits above the carousel (header)
  // and below it (pagination dots, legend — their heights don't depend on
  // the cards), split across `rows` rows, minus each card's own chrome.
  // Measured from the panel rather than the viewport itself: the viewport
  // shrinks to its content, so measuring it would never let cards grow back
  // once the window gets taller. Only meaningful for a panel with a fixed
  // height — see measureMaxBoxPx() for when it's used.
  private fittingBoxPx(viewport: HTMLElement, track: HTMLElement): number {
    const panel = this.panelEl.nativeElement;
    const px = (value: string): number => parseFloat(value) || 0;
    const panelStyle = getComputedStyle(panel);
    const contentBottom = panel.getBoundingClientRect().bottom - px(panelStyle.borderBottomWidth) - px(panelStyle.paddingBottom);
    let below = 0;
    for (let el = viewport.nextElementSibling as HTMLElement | null; el; el = el.nextElementSibling as HTMLElement | null) {
      const style = getComputedStyle(el);
      below += el.getBoundingClientRect().height + px(style.marginTop) + px(style.marginBottom);
    }
    const viewportStyle = getComputedStyle(viewport);
    const available =
      contentBottom - viewport.getBoundingClientRect().top - below - px(viewportStyle.paddingTop) - px(viewportStyle.paddingBottom);
    const perRow = (available - px(getComputedStyle(track).rowGap) * (this.rows - 1)) / this.rows;
    // A top/bottom LabelPosition adds the name's line(s) above/under the
    // ring — the tallest one counts (its height follows the font/width, not
    // the box). left/right labels sit beside the ring and add no height.
    let labelPx = 0;
    track.querySelectorAll<HTMLElement>(".nx-circular-chart-outer-label--top, .nx-circular-chart-outer-label--bottom").forEach(label => {
      const style = getComputedStyle(label);
      labelPx = Math.max(labelPx, label.getBoundingClientRect().height + px(style.marginTop) + px(style.marginBottom));
    });
    return Math.max(MIN_FIT_BOX_PX, Math.floor(perRow - CARD_CHROME_PX - labelPx));
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (!changes.rawConfig && !changes.trendResponse) {
      return;
    }
    // rawConfig.ApiUrl set — this component fetches the trend response
    // itself and uses THAT, neglecting the `trendResponse` @Input entirely
    // (per product decision: an ApiUrl on the config always wins).
    if (this.rawConfig?.ApiUrl) {
      this.fetchTrendData(this.rawConfig.ApiUrl);
      return;
    }
    this.fetchFailed = false;
    this.loading = false;
    // No ApiUrl — when the host also hasn't supplied a (non-empty)
    // trendResponse @Input, there's no live trend source at all, so fall
    // back to each Configuration[] entry's own hardcoded Data (see
    // buildCircularChartConfigs()'s own comment for why that needs an
    // explicit flag rather than just an empty trendResponse). A host that
    // DOES push its own trendResponse keeps the existing API-response
    // behavior — matched-only, dropping unmatched configured items.
    const hasTrendResponse = !!this.trendResponse && this.trendResponse.length > 0;
    this.applyConfigs(this.trendResponse ?? [], !hasTrendResponse);
  }

  // Factored out of ngOnChanges so onYearChange() below can reuse the
  // exact same fetch-and-apply flow (loading/skeleton/error handling all
  // included) instead of duplicating it — the only thing that changes
  // between an initial ApiUrl load and a year-driven reload is the URL
  // itself.
  private fetchTrendData(url: string): void {
    const token = ++this.requestToken;
    this.fetchFailed = false;
    this.loading = true;
    this.skeletonItems = Array.from({ length: this.skeletonCount(visibleCircularChartCount(this.rawConfig)) }, (_, i) => i);
    this.configService.fetchTrendResponse(url).subscribe({
      next: response => {
        if (token === this.requestToken) {
          this.loading = false;
          this.applyConfigs(response ?? [], false);
        }
      },
      error: () => {
        if (token === this.requestToken) {
          console.error(`[NxCircularChartCollection] ApiUrl "${url}" failed to load — rendering with no trend data.`);
          this.loading = false;
          this.fetchFailed = true;
          this.applyConfigs([], false);
        }
      }
    });
  }

  private applyConfigs(trendResponse: TrendNode[], useConfigFallback: boolean): void {
    this.circularCharts = this.rawConfig ? buildCircularChartConfigs(this.rawConfig, trendResponse, useConfigFallback) : [];
    // New cards (and maybe pagination/legend) change what fits.
    this.scheduleFit();
    // rawConfig.SeriesPalette when the host actually configured one (a
    // JSON-encoded string on a real upstream payload — see
    // parseSeriesPalette()'s own comment), else the shared
    // DEFAULT_SERIES_PALETTE fallback — see SeriesPaletteEntry's own
    // comment. Resolved once here, not per-chart/per-legend-item, so every
    // child <app-nx-circular-chart>'s own [palette] binding below AND the
    // legend built right after always agree on the exact same array.
    const parsedPalette = parseSeriesPalette(this.rawConfig?.SeriesPalette);
    this.seriesPalette = parsedPalette?.length ? parsedPalette : DEFAULT_SERIES_PALETTE;
    this.selectedId = null;
    this.currentColumnOffset = 0;
    this.applyDefaultSelection();
    // Legend is derived from the UNION of every circular chart's own slice
    // labels/colors, not just the first chart's — different charts in the
    // same collection can each carry their own subset of categories (e.g.
    // DISSOLVED adding an "Other impact" slice no other chart has), and all
    // of them still need to show up in the one shared legend. Dedup by
    // label, keeping the color/shape from wherever that label was first
    // seen (ordered by circularCharts order, then by that chart's own slice
    // order). Shape always comes from this.seriesPalette at that SAME
    // index color would fall back to — a slice's own explicit `color`
    // (CircularChartSlice has no shape field of its own) still borrows its
    // legend shape from the palette slot, since nothing else defines one.
    const seen = new Map<string, { color: string; shape: MarkerShape; imageUrl?: string | null }>();
    this.circularCharts.forEach(chart =>
      (chart.data ?? []).forEach((d, i) => {
        if (!seen.has(d.x)) {
          const paletteEntry = this.seriesPalette[i % this.seriesPalette.length];
          // Shape: "Image" with no actual ImageUrl has nothing to render —
          // see SeriesPaletteEntry.ImageUrl's own comment — falls back to
          // "Circle" same as any other unrecognized shape rather than
          // rendering a broken/empty swatch.
          const resolvedShape = this.toSwatchShape(paletteEntry.Shape);
          const shape = resolvedShape === MarkerShape.Image && !paletteEntry.ImageUrl ? MarkerShape.Circle : resolvedShape;
          seen.set(d.x, {
            color: d.color ?? paletteEntry.Color,
            shape,
            imageUrl: paletteEntry.ImageUrl
          });
        }
      })
    );
    this.legendItems = Array.from(seen, ([label, { color, shape, imageUrl }]) => ({ label, color, shape, imageUrl }));
    // ApiUrl mode reaches this callback from an RxJS `subscribe()` — a
    // DIFFERENT change-detection cycle than the one Angular already runs
    // for a synchronous ngOnChanges (the trendResponse-only, non-ApiUrl
    // path above). Confirmed live: without this, circularCharts/legendItems
    // update correctly but NxCircularChartComponent's own *ngIf-gated views
    // (its chart/empty-ring) stay stuck on their pre-fetch state even
    // though its class bindings (e.g. isEmpty) DO update — a structural-
    // directive desync specific to the async path. Forcing a check here,
    // right after the data that feeds those child *ngFor'd components
    // changes, closes that gap.
    this.cdr.detectChanges();
  }

  // Case-insensitive normalization, same reasoning as nx-map's own
  // capitalizeShape() (NXMapBuilderService) — a real upstream config's
  // Shape casing has no reason to match MarkerShape's own values exactly, and a raw JSON value is untyped at runtime regardless
  // of what SeriesPaletteEntry.Shape claims. Anything absent or not one of
  // the known values (a typo, "Image" with no ImageUrl handling built yet)
  // falls back to "Circle" — the legend always shows SOME recognizable
  // swatch rather than silently rendering nothing.
  private static readonly KNOWN_SWATCH_SHAPES: MarkerShape[] = Object.values(MarkerShape);

  private toSwatchShape(shape: string | undefined | null): MarkerShape {
    const match = shape ? NxCircularChartCollectionComponent.KNOWN_SWATCH_SHAPES.find(s => s.toLowerCase() === shape.toLowerCase()) : undefined;
    return match ?? MarkerShape.Circle;
  }

  // SelectedChartName (rawConfig): the chart it names (marked
  // defaultSelected by the transform) is selected as each set of charts
  // loads (applyConfigs() has just cleared
  // the selection), exactly as if clicked — so the host gets the same
  // sublayersSelected event. Deferred a tick so the cards have rendered and
  // the host's own state isn't changed mid change-detection. Skipped if the
  // charts were replaced again meanwhile, or the user already picked one.
  private applyDefaultSelection(): void {
    if (this.defaultSelectTimer !== undefined) {
      clearTimeout(this.defaultSelectTimer);
      this.defaultSelectTimer = undefined;
    }
    const chart = this.circularCharts.find(c => c.defaultSelected && c.selectable !== false);
    if (!chart) {
      return;
    }
    this.defaultSelectTimer = setTimeout(() => {
      this.defaultSelectTimer = undefined;
      if (this.circularCharts.includes(chart) && this.selectedId === null) {
        this.onCircularChartSelected(chart);
      }
    }, 0);
  }

  onCircularChartSelected(circularChart: CircularChartConfig): void {
    // ActionCommand NoAction — the card already ignores clicks; guarded
    // here too so nothing is ever emitted for it.
    if (circularChart.selectable === false) {
      return;
    }
    const alreadySelected = this.selectedId === circularChart.id;
    // SelectedChartName set: radio-like, never nothing selected. Clicking
    // the selected chart again goes back to the default one; clicking the
    // default itself keeps it selected (no event).
    const defaultChart = this.circularCharts.find(c => c.defaultSelected && c.selectable !== false);
    if (alreadySelected && defaultChart) {
      if (defaultChart !== circularChart) {
        this.onCircularChartSelected(defaultChart);
      }
      return;
    }
    this.selectedId = alreadySelected ? null : circularChart.id;

    const allIds = this.circularCharts.flatMap(d => d.sublayerIds ?? [d.id]);

    this.sublayersSelected.emit({
      selectedId: alreadySelected ? null : circularChart.sublayerIds?.[0] ?? circularChart.id,
      allIds,
      slices: alreadySelected ? undefined : circularChart.data
    });
  }
}
