import {
  AfterViewInit,
  Component,
  ElementRef,
  HostListener,
  Input,
  OnChanges,
  OnDestroy,
  SimpleChanges,
  ViewChild
} from "@angular/core";
import { DomSanitizer, SafeHtml } from "@angular/platform-browser";
import { forkJoin, of, Subscription } from "rxjs";
import { catchError, map, switchMap } from "rxjs/operators";
import {
  Maps,
  MapsComponent,
  Marker,
  DataLabel,
  MapsTooltip,
  NavigationLine,
  Polygon,
  Selection,
  Zoom,
  IMarkerClickEventArgs
} from "@syncfusion/ej2-angular-maps";
import {
  LayerFileEnvelope,
  MapConfig,
  MapCircularChartSelection,
  MapGroup,
  MapOptions,
  MapPoint,
  MetricOverlayRecord,
  MetricOverlayTooltip,
  PointMetric,
  TooltipComponentEntry,
  TooltipTemplateConfig,
  TooltipTemplateItem
} from "./model/nx-map-model";
import { NXMapAppConfig } from "./model/nx-map-app-config";
import {
  DEFAULT_TOOLTIP_TEMPLATE,
  EMPTY_PLACEHOLDER_SHAPE,
  GroupEntry,
  HeadingNode,
  LayerRegionNode,
  LayerTreeNode,
  NXMapBuilderService,
  ShapeFeatureEntry,
  ShapeFeatureGroupNode,
  isLayerRegionNode
} from "./services/nx-map-builder.service";
import { NXMapConfigService } from "./services/nx-map-config.service";
import { buildAppConfig, RawLayerNode, slugifyLayerFileName } from "./services/parent-config-transform";

// Marker clustering needs no separate module — it's part of Marker, driven
// entirely by each marker group's `clusterSettings` (see the builder
// service). Injecting Marker is enough.
// Selection stays injected even though selectionSettings is no longer set
// anywhere (see buildBaseMapFields()'s own comment) — the `shapeSelected`
// event onShapeSelected() relies on for zoom-to-feature is part of this
// module, confirmed live to still need it (its absence is what caused the
// original "Module Selection is not available" warning and a dead click).
Maps.Inject(Zoom, Marker, DataLabel, MapsTooltip, NavigationLine, Polygon, Selection);

// How far Syncfusion's cached layout size (availableSize) may differ from
// the map element's real size before it counts as stale (see
// NxMapDemoComponent.documentVisibilityHandler) — a few px of difference is
// normal (e.g. 856 vs 859 tall), the hidden-render fallback is hundreds off.
const MAP_SIZE_TOLERANCE_PX = 10;

// scheduleGeometrySettle() delays. A window resize waits past Syncfusion's
// own mapsOnResize() re-render (a fixed 500ms setTimeout in ej2-maps) plus
// margin, so the correction runs against the re-rendered map; fullscreen
// keeps the 400ms it always used.
const WINDOW_RESIZE_SETTLE_DELAY_MS = 900;
const FULLSCREEN_SETTLE_DELAY_MS = 400;

// Named tooltip-tile HTML layouts — selected via TooltipTemplateConfig.layout
// (see its own comment), defaulting to "default" below. Every renderer gets
// the exact same per-item Syncfusion ${field} placeholders to work with —
// v_/u_/c_/v2_/u2_/d2_/v3_/u3_/d3_/dt_/dd_/lim_/limd_<metricId>, populated by
// NXMapBuilderService.toMarker() for whatever metric ids
// deriveTooltipTemplate() (below) ends up with — only the HTML/CSS
// wrapping them differs between layouts. Ship a different tile shape for
// another deployment (a different card design, a compact single-line
// tile, whatever) by adding a new entry here and pointing
// tooltipTemplate.layout at its key — nothing about key derivation,
// marker field population, or matching rules needs to change alongside
// it, all of that is layout-agnostic.
const TOOLTIP_TILE_LAYOUTS: Record<string, (item: TooltipTemplateItem) => string> = {
  default: item => {
    const key = item.metricId;
    const title = item.title ?? key.toUpperCase();
    return `
      <div class="mtt-stat \${sparkClass_${key}}" data-metric="${key}" data-spark-title="${title}">
        <div class="mtt-label">${title}</div>
        <div class="mtt-value" style="color: \${c_${key}};">\${v_${key}}<span class="mtt-limit" style="display: \${limd_${key}};"> / \${lim_${key}}</span> <span class="mtt-unit">\${u_${key}}</span></div>
        <div class="mtt-timestamp" style="display: \${dd_${key}};">\${dt_${key}}</div>
        <div class="mtt-value2" style="display: \${d2_${key}};">\${v2_${key}} <span class="mtt-unit">\${u2_${key}}</span></div>
        <div class="mtt-value3" style="display: \${d3_${key}};">\${v3_${key}} <span class="mtt-unit">\${u3_${key}}</span></div>
        <template class="mtt-spark-src">\${spark_${key}}</template>
        <template class="mtt-spark-big-src">\${sparkBig_${key}}</template>
      </div>
    `;
  }
};

@Component({
  selector: "app-nx-map-demo",
  templateUrl: "./nx-map-demo.component.html",
  styleUrls: ["./nx-map-demo.component.scss"]
})
export class NxMapDemoComponent implements OnChanges, AfterViewInit, OnDestroy {
  // The host's own payload — one node per layer (root = base layer, each
  // Configuration[] entry = a static layer), matching parent-config-
  // transform.ts's RawLayerNode shape. Everything else on this component
  // stays dormant until this actually arrives; there's no bundled default
  // config to fall back on, since a real host always supplies this via
  // ngOnChanges (see below), never at construction time.
  @Input() parentConfig?: RawLayerNode;

  // Set by an external circular chart/category panel (via the host — see
  // app.component.ts) when it selects or deselects a metric card. Flows in
  // as a plain @Input, handled in ngOnChanges below, rather than the host
  // reaching in and calling a method on this component directly through a
  // @ViewChild/@ViewChildren reference — this component doesn't need to
  // know what a "circular chart" is either way, it just reacts to its own Input
  // changing like it does for parentConfig. See applyCircularChartSelectionChange()
  // for what a change here actually does.
  @Input() circularChartSelection?: MapCircularChartSelection | null;

  // The host's own global user preference (e.g. userSettings.dateFormat in
  // the real integration — this demo has no such settings service, so it's
  // just an @Input a host can bind if it has one). FALLBACK only —
  // parentConfig's own TooltipFormat.DateFormat (applyDateFormat() below)
  // wins whenever the config sets one; this is used only when it doesn't,
  // per feedback: an explicit per-widget/layer config value should override
  // a generic user preference, not the other way round. Reacted to
  // independently in ngOnChanges below (not just alongside parentConfig)
  // since a host may flip this after the map's already loaded, e.g. the
  // user changing their date-format preference mid-session.
  @Input() userDateFormat?: string;

  // A CSS class name appended onto .nx-map's own root element (see the
  // template) — same mechanism/purpose as
  // NxCircularChartCollectionComponent.theme (nx-circular-chart-collection.component.ts),
  // but deliberately a SEPARATE @Input, not read off parentConfig, since
  // RawLayerNode already has its own unrelated `Theme` field (an app-wide
  // marker/layer color theme name, see its own comment) — reusing that
  // name here would collide with a completely different existing concept.
  // "elevated" is the one value that currently maps to any actual CSS (the
  // border/border-radius/box-shadow/box-sizing "card" chrome — see
  // nx-map-demo.component.scss's own .nx-map.elevated). Absent/empty/any
  // other string leaves .nx-map with none of that chrome.
  @Input() panelTheme?: string | null;

  // Both assigned outside the constructor (mapInstance by Angular's
  // @ViewChild after view init, mapOptions asynchronously by rebuildMap()
  // once ngOnChanges' forkJoin resolves) — every read of either is already
  // guarded (template uses `?.` throughout, TS-side callers check
  // `if (!this.mapOptions)` / `if (this.mapInstance)` before use), so `!`
  // just tells the compiler what's already true at runtime.
  @ViewChild("mapInstance") mapInstance!: MapsComponent;

  mapOptions!: MapOptions;
  // Gates the *ngIf on <ejs-maps> ALONGSIDE mapOptions — see setMapStyle()'s
  // own comment on why a base-map style swap needs to fully destroy and
  // recreate the Syncfusion component instance rather than just feed it new
  // @Input values.
  mapVisible = true;
  layerPanelOpen = false;
  basemapPanelOpen = false;
  layerTree: (LayerTreeNode | LayerRegionNode)[] = [];

  // Every theme name in the registry, for the layer panel's per-layer theme
  // <select> — static (doesn't depend on mapOptions/layerTree), populated
  // in the constructor body (NOT as a field initializer — those can run
  // before constructor-injected `this.builder` is assigned).
  themeNames: string[] = [];

  // Fallback position before the real toolbar rect is measured (or if it
  // can't be found at all) — overwritten by alignLayerControl() below.
  layerBtnTop = 8;
  layerBtnRight = 90;
  panelTop = 50;
  panelMaxHeight = 500;

  // Mirrors the main layer's current baseMapType, purely for the
  // Shape/Map/Satellite toggle's own active-button styling — the real
  // source of truth is the builder's main layer config. Defaults to "shape"
  // to match MapConfig.baseMapType's own documented default.
  mapStyle: "shape" | "osm" | "satellite" = "shape";

  // Which options the base-map style dropdown offers, and in what order —
  // driven by the main layer's own MapConfig.availableBaseMapTypes (a
  // comma-separated string parsed in loadMap() below). Defaults to all
  // three, in this order, until a config actually resolves.
  baseMapTypeOptions: Array<"shape" | "osm" | "satellite"> = ["shape", "osm", "satellite"];

  // Display labels for the dropdown — "shape" reads as "Simple" and "osm"
  // reads as "Map", to match the conventional Map/Satellite switch naming
  // (see the template's own comment on the basemap-control). Both differ
  // from their underlying baseMapType value, which stays "shape"/"osm" —
  // only the label shown to the user changed.
  readonly baseMapTypeLabels: Record<"shape" | "osm" | "satellite", string> = {
    shape: "Simple",
    osm: "Map",
    satellite: "Satellite"
  };

  // .basemap-control's own right offset — sits just left of .layer-control
  // (the layer LIST button, itself pinned closest to the zoom toolbar),
  // spaced by the layer button's width (36px) plus the same 8px gap
  // alignLayerControl() uses elsewhere.
  get basemapBtnRight(): number {
    return this.layerBtnRight + 36 + 8;
  }

  // Same chained-offset pattern as basemapBtnRight above.
  get maximizeBtnRight(): number {
    return this.basemapBtnRight + 36 + 8;
  }

  // Sits just left of maximize — only actually rendered while mapProblems
  // has anything in it (see its own comment), same *ngIf-gated-control
  // pattern the coordinate-picker toggle already uses.
  // coordinatePickerBtnRight below accounts for this slot only being
  // reserved when the warning icon is actually visible, so the
  // coordinate-picker toggle doesn't leave (or need) an empty gap
  // whenever there are no problems to show.
  get warningBtnRight(): number {
    return this.maximizeBtnRight + 36 + 8;
  }

  // Furthest-left control — the coordinate-picker toggle.
  get coordinatePickerBtnRight(): number {
    return (this.mapProblems.length ? this.warningBtnRight : this.maximizeBtnRight) + 36 + 8;
  }

  // Dev-tool toggle: while true, clicking empty map area (anywhere
  // resolveClickedGraphic() doesn't already resolve to an existing
  // marker/shape — see onMapClick()) drops a temporary marker labeled
  // with that click's own lat/long, so an existing marker's exact
  // position can be judged/adjusted by clicking right next to it and
  // comparing. Off by default so normal map clicks/panning are
  // unaffected until deliberately turned on.
  coordinatePickerActive = false;

  // Whether the toolbar button shows at all — driven by MainLayerSettings'
  // own coordinatePickerEnabled (see MapConfig's own comment), set in
  // loadMap()'s subscribe. Defaults false (opt-in) until a config
  // resolves.
  coordinatePickerEnabled = false;

  // Real source of truth is document.fullscreenElement (kept in sync by
  // onFullscreenChange() below) — this is just what the button's icon/title
  // renders off. Two-way sync matters because fullscreen can also be
  // exited without the button (Esc key, browser's own "Exit full screen"
  // affordance), which fires the same fullscreenchange event.
  isFullscreen = false;

  toggleFullscreen(): void {
    if (document.fullscreenElement) {
      document.exitFullscreen();
      return;
    }
    // .nx-map itself, not the whole page/host — this is the map plus
    // its own layer/basemap controls, not any circular chart panel or other widget
    // a parent component might be rendering alongside it.
    this.elRef.nativeElement.querySelector(".nx-map")?.requestFullscreen();
  }

  @HostListener("document:fullscreenchange")
  onFullscreenChange(): void {
    this.isFullscreen = !!document.fullscreenElement;
    // The map's own container size just changed (viewport-filling now, or
    // back to its normal in-page size) — same toolbar re-measure any other
    // resize needs (see onMapResize()'s own comment for why a flat
    // one-shot delay isn't reliable — the toolbar can still be mid-move
    // well past a short guess, confirmed live for a window drag-resize;
    // the same risk applies here). scheduleAlignLayerControl()'s own
    // stability poll (up to ~1.2s) replaces the flat 150ms delay this used
    // to be.
    this.resizeAlignAttempt = 0;
    this.scheduleAlignLayerControl();
    // Reported live: the layer/maximize buttons can end up sitting ON TOP
    // of Syncfusion's own zoom toolbar buttons after a maximize/restore —
    // the stability poll above only covers realignment for the
    // fullscreen SIZE change itself, but the corrective work below
    // (triggerSettleZoomCycle()'s own zoom-in/zoom-out, or a full
    // applyBaseMapStyle() rebuild) moves the toolbar AGAIN, well after
    // that poll has already settled and stopped watching. Scheduled from
    // each call site below, once that corrective work should have
    // actually finished.
    clearTimeout(this.fullscreenAlignFinalTimer);

    // Reported live: a shape-mode map can go entirely invisible after
    // toggling fullscreen either direction (both entering AND leaving) —
    // same root symptom triggerSettleZoomCycle() already exists for
    // (Syncfusion's own internal pan/scale transform staying stale against
    // the container's real, just-changed geometry — see that method's own
    // comment for why mapsOnResize()/observeContainerResize()'s own
    // ResizeObserver, which DOES already fire here since fullscreen is a
    // genuine size change, only recomputes SIZE and doesn't fix this),
    // just a more severe presentation (the whole map, not just its top
    // edge). Run after fullscreenchange settles instead of after
    // `loaded`/Reset — a real toolbar zoom-in/zoom-out is what actually
    // forces Syncfusion to recalculate against the new geometry.
    //
    // hasZoomedSinceFullscreenToggle (see its own comment) upgrades this to
    // a FULL rebuild (applyBaseMapStyle(), same as Reset — the view snaps
    // back to the configured center/zoom) whenever a real zoom happened
    // since fullscreen was last toggled — confirmed live that a real zoom
    // in between leaves a stale pan/translate baseline the lighter
    // zoom-in/zoom-out cycle alone can't recover from. Plain
    // maximize/restore with no zoom in between keeps the lighter,
    // view-preserving fix. Consumed (reset false) either way, so the next
    // toggle starts from a clean read of whether ANOTHER zoom happened
    // since.
    this.scheduleGeometrySettle(FULLSCREEN_SETTLE_DELAY_MS);
  }

  // The stale-transform correction onFullscreenChange()'s comment above
  // describes, shared with every other change to the map's container
  // geometry — fullscreen, a browser zoom / window resize
  // (onWindowResize()), and the map becoming visible again after one of
  // those happened while it was hidden (observeContainerResize() /
  // documentVisibilityHandler). Reported live (host application, same
  // shape-mode-only class as the Musandam/fullscreen bugs — never
  // reproduces in this demo): browser zoom to 90% made the map content
  // invisible (controls still there; the layer group left at
  // translate(-16392, -10988)) until zooming back to 100%. A browser zoom
  // is a window resize: Syncfusion re-renders via its own mapsOnResize(),
  // which recomputes SIZE only and leaves exactly this stale pan/scale
  // transform — see triggerSettleZoomCycle()'s comment.
  //
  // Debounced: every call restarts the wait, so a drag-resize or a burst
  // of zoom steps settles once. If the map is hidden when the wait ends
  // (0x0 container, or a background tab), correcting it now would do
  // nothing — geometrySettlePending defers it until it's visible again.
  private scheduleGeometrySettle(delayMs: number): void {
    clearTimeout(this.fullscreenSettleZoomTimer);
    clearTimeout(this.fullscreenRebuildSettleTimer);
    this.fullscreenSettleZoomTimer = setTimeout(() => {
      if (!this.isMapVisible()) {
        this.geometrySettlePending = true;
        return;
      }
      this.geometrySettlePending = false;
      const needsFullRebuild = this.hasZoomedSinceFullscreenToggle;
      this.hasZoomedSinceFullscreenToggle = false;
      if (!needsFullRebuild) {
        this.triggerSettleZoomCycle();
        this.scheduleFinalAlignAfterSettleCycle();
        return;
      }
      // Same two-step timing resetToConfiguredView() uses for the Reset
      // button — applyBaseMapStyle()'s own destroy/recreate needs its own
      // settle window before triggerSettleZoomCycle() runs against the
      // freshly rebuilt instance, not the same tick.
      this.applyBaseMapStyle(this.mapStyle);
      this.fullscreenRebuildSettleTimer = setTimeout(() => {
        this.triggerSettleZoomCycle();
        this.scheduleFinalAlignAfterSettleCycle();
      }, 400);
    }, delayMs);
  }

  // True while a geometry settle is waiting for the map to be visible.
  private geometrySettlePending = false;

  private isMapVisible(): boolean {
    if (document.visibilityState === "hidden") {
      return false;
    }
    const el = (this.mapInstance as any)?.element as HTMLElement | undefined;
    return !!el?.isConnected && el.clientWidth > 0 && el.clientHeight > 0;
  }

  private fullscreenSettleZoomTimer: ReturnType<typeof setTimeout> | undefined;
  private fullscreenRebuildSettleTimer: ReturnType<typeof setTimeout> | undefined;
  private fullscreenAlignFinalTimer: ReturnType<typeof setTimeout> | undefined;

  // triggerSettleZoomCycle()'s own zoom-in ('zoomin' immediately, 'zoomout'
  // ~1200ms later, settled/hidden ~1200ms after THAT — see its own comment)
  // regenerates/repositions Syncfusion's zoom toolbar right along with it —
  // scheduleAlignLayerControl()'s own stability poll (already run earlier
  // in onFullscreenChange(), for the fullscreen SIZE change itself) has
  // long since finished and stopped watching by the time that happens, so
  // this button realignment has to be scheduled fresh, timed past the
  // cycle's own ~2.4s total duration.
  private scheduleFinalAlignAfterSettleCycle(): void {
    clearTimeout(this.fullscreenAlignFinalTimer);
    this.fullscreenAlignFinalTimer = setTimeout(() => {
      this.resizeAlignAttempt = 0;
      this.scheduleAlignLayerControl();
    }, 2600);
  }

  // Filter-tree search box — plain text, matched case-insensitively against
  // layer/heading/group names and leaf labels (see matchesSearch() and the
  // per-level xMatchesSearch() helpers below).
  filterText = "";

  // Brief on-screen confirmation of the last marker/polygon/circle click —
  // see showToast()/onMarkerClick()/onMapClick().
  toastMessage: string | null = null;

  // Every reportLayerProblem() message from the CURRENT loaded map config —
  // a bad LayerFileLists/LayerAPIURL entry, a layer file with no
  // layerConfig, the main layer's own shape file missing, or the whole
  // config failing to load at all (see loadMap()'s own error handling).
  // Reset once per loadMap() call (a fresh config load supersedes
  // whatever the previous one left behind), NOT per circular-chart
  // selection — these describe the map's own STATIC setup, not a
  // particular click, so they need to persist across selections/clears
  // the way metricOverlayProblems below deliberately doesn't. `hint` is
  // an optional short "how to actually fix this" suggestion — reportLayerProblem()/
  // reportDataOverlayProblem() supply one wherever the fix is concrete
  // enough to state (e.g. "check LayerFileLists' spelling"), omitted
  // where it wouldn't be (a generic upstream failure with no specific
  // culprit to point at).
  layerProblems: { message: string; hint?: string }[] = [];
  // Every reportDataOverlayProblem() message from the CURRENT circular
  // chart selection's own fetch — see applyCircularChartSelectionChange()'s
  // own comment for when this resets (per selection, unlike layerProblems
  // above).
  metricOverlayProblems: { message: string; hint?: string }[] = [];
  // Union of both lists above, in report order — what the warning icon
  // (warningBtnRight) and its dropdown actually render: hidden entirely
  // while empty, shown listing every current problem (of EITHER kind)
  // once any exist. Recomputed on every read rather than cached — both
  // source arrays are small and change rarely enough that this isn't
  // worth the extra state to keep in sync.
  get mapProblems(): { message: string; hint?: string }[] {
    return [...this.layerProblems, ...this.metricOverlayProblems];
  }
  warningPanelOpen = false;

  // True only while applyCircularChartSelectionChange()'s own metric-overlay
  // fetch is actually in flight (a real network round trip to
  // nxAppConfig.dataApiUrl) — drives a spinner over the map itself so a
  // slow/real API doesn't leave the map looking unresponsive between the
  // click and the overlay markers/tooltips actually updating. Never true
  // for a clear (selectedId: null — applyMetricSelection() runs
  // synchronously, no fetch at all).
  metricOverlayLoading = false;

  // True only while triggerSettleZoomCycle()'s own zoom-in/zoom-out is in
  // flight — drives the same loading-overlay treatment as
  // metricOverlayLoading so that corrective cycle (visibly a real zoom
  // animation in and back out) is hidden behind a spinner instead of
  // showing as a jarring, unexplained zoom flash on first load/reload and
  // Reset.
  settleZoomCycleActive = false;

  // buildAppConfig(parentConfig) — a description of WHERE each piece of
  // data comes from (inline/file/api), not the map data itself. See
  // ngOnChanges()/loadMap() for how it's resolved into the MapConfig[] the
  // builder service expects. Definite-assignment: only ever set once
  // parentConfig actually arrives (ngOnChanges), never at construction.
  private nxAppConfig!: NXMapAppConfig;
  // See loadMap()'s own comment on why this needs to be unsubscribable —
  // unsubscribed both there (a fresh call supersedes any still-in-flight
  // previous one) and in ngOnDestroy().
  private loadMapSubscription?: Subscription;
  // See applyCircularChartSelectionChange()'s own comment — same
  // unsubscribed-on-supersede/destroy reasoning as loadMapSubscription.
  private metricOverlaySubscription?: Subscription;
  private configs: MapConfig[] = [];

  // The main/static layers' own explicitly-authored tooltip layout, if
  // any (see loadMap()'s own comment on where this comes from) — undefined
  // when no layer sets one at all. Purely the "pin these titles/this
  // order/this many columns" override; NEVER the only source of which
  // metric ids get a tile at all — see deriveTooltipTemplate().
  private staticTooltipTemplate: TooltipTemplateConfig | undefined;

  // Kept as fields (rather than only local variables inside loadMap()) so
  // applyCircularChartSelectionChange()/applyMetricSelection() can re-derive from
  // them later without re-fetching the base layer/static layers all over
  // again.
  private baseConfig: MapConfig | undefined;
  private baseShape: any;
  private staticLayerResults: { config: MapConfig; shape: any }[] = [];
  // Snapshot of each static layer's groups exactly as last loaded (index-
  // aligned with staticLayerResults) — kept separately because
  // applyCircularChartSelectionChange() below needs each group's ORIGINAL points as
  // position/name/value anchors even after a prior selection has replaced
  // staticLayerResults' groups with synthetic ones; deriving from an
  // already-selection-mutated copy on a second click would lose the
  // originals. Set once in loadMap()'s subscribe.
  private staticLayerGroupsOriginal: MapGroup[][] = [];
  // See setMapStyle()'s own comment — the base layer's originally-configured
  // zoomFactor, restored whenever swapping back to a tile (osm/satellite)
  // style after baseConfig.zoomFactor was temporarily overwritten to 1 for
  // "shape".
  private configuredZoomFactor: number | undefined;

  // Set by applyBaseMapStyle() (a style switch OR the toolbar Reset button,
  // both funnel through it) for the duration of its destroy/recreate cycle,
  // cleared once the fresh <ejs-maps> element's own initial render actually
  // finishes (onMapLoaded()). Reported live: clicking Reset on a tile
  // (Map/Satellite) style zoomed all the way out instead of landing on the
  // configured center/zoomFactor — the toolbar Reset button's OWN built-in
  // zoom-to-"initial" behavior fires zoomComplete on the OLD (not yet
  // destroyed) Syncfusion instance before applyBaseMapStyle()'s 50ms-later
  // rebuild replaces it, and onZoomComplete()'s tile-center-preserving fix
  // was capturing/reapplying THAT transitional state — Syncfusion's own
  // "initial" zoom (already documented above as not matching our configured
  // view) — moments before the correct rebuild would have overridden it
  // anyway, but that reapply left a mark. Skipping the override entirely
  // while this is true avoids the interaction; the plain refresh() call
  // still runs regardless, same as always.
  private suppressZoomCenterOverride = false;
  private suppressZoomCenterOverrideTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private builder: NXMapBuilderService,
    private configService: NXMapConfigService,
    private elRef: ElementRef<HTMLElement>,
    private sanitizer: DomSanitizer
  ) {
    this.themeNames = this.builder.getThemeNames();
  }

  // The host drives this component purely through the parentConfig @Input —
  // there's no construction-time default to fall back on, so everything
  // (buildAppConfig() + the whole resolve/rebuild pipeline) starts here
  // rather than in ngOnInit(), and re-runs in full on every subsequent
  // change too (e.g. the host swapping in a different widget's config),
  // not just the first one.
  ngOnChanges(changes: SimpleChanges): void {
    if (changes["circularChartSelection"]) {
      this.applyCircularChartSelectionChange();
    }
    // Only re-applies the format itself (NOT a full loadMap()/rebuildMap())
    // when just userDateFormat changed post-load — nxAppConfig (and
    // everything else about the map) is untouched, this is purely a
    // display-preference update. A userDateFormat change that arrives
    // BEFORE the first parentConfig load is instead picked up for free by
    // applyDateFormat()'s own call inside loadMap() below, once nxAppConfig
    // actually exists.
    if (changes["userDateFormat"] && !changes["parentConfig"] && this.nxAppConfig) {
      this.applyDateFormat();
    }
    if (!changes["parentConfig"] || !this.parentConfig) {
      return;
    }
    this.nxAppConfig = buildAppConfig(this.parentConfig);
    this.loadMap(this.nxAppConfig);
  }

  // Single source of truth for dateFormat priority — this widget's own
  // parentConfig-driven TooltipFormat.DateFormat FIRST (an explicit
  // per-widget/layer config override should win over a generic preference),
  // falling back to userDateFormat (the host's own global user-preference
  // @Input, e.g. userSettings.dateFormat, if bound) only when the config
  // doesn't set one, then finally NXMapBuilderService's own hardcoded
  // default (undefined here leaves whatever that default already is
  // untouched — see setDateFormat()'s own comment). Called both from
  // loadMap() (a fresh config load) and ngOnChanges() below (a later
  // userDateFormat-only change) so both paths resolve the exact same
  // priority instead of duplicating it.
  private applyDateFormat(): void {
    this.builder.setDateFormat(this.nxAppConfig?.tooltipFormat?.dateFormat ?? this.userDateFormat, undefined);
  }

  private loadMap(appConfig: NXMapAppConfig): void {
    // Reported live (real host integration, not this demo): switching away
    // from the map's own tab while this fetch chain was still in flight
    // (host destroys this component, e.g. *ngIf) left the subscription
    // itself still running — RxJS/HttpClient don't cancel an in-flight
    // request just because the component that started it got destroyed.
    // Its `next` callback then fired AFTER teardown, feeding fresh
    // mapOptions into (and triggering further async rendering against) a
    // Syncfusion instance whose DOM was already gone — confirmed live as
    // an uncaught TypeError deep inside Syncfusion's own async shape-render
    // pipeline (Marker.markerRender's querySelectorAll on a null element).
    // loadMapSubscription (unsubscribed both here, on a fresh call, and in
    // ngOnDestroy() below) stops that callback from ever running once
    // either happens — a genuinely stale fetch this component no longer
    // cares about, not just a race to prevent.
    this.loadMapSubscription?.unsubscribe();
    // A fresh config load supersedes whatever the PREVIOUS one's own
    // reportLayerProblem() calls left behind — see layerProblems' own
    // comment for why this resets HERE (once per load) rather than per
    // circular-chart selection the way metricOverlayProblems does.
    this.layerProblems = [];
    this.warningPanelOpen = false;
    // Resolved SEQUENTIALLY (not inside the forkJoin below) specifically so
    // baseConfig.layerName — the one and only source of truth for the base
    // layer's name — is already known before anything that needs it (the
    // base layer's own name-based shape lookup, and each child layer's
    // default parentLayerName) gets resolved. There's deliberately no
    // separate "base layer name" field on NXMapAppConfig to pass to those in
    // parallel instead — see its own comment for why.
    this.loadMapSubscription = this.configService
      .resolve(appConfig.baseLayerConfigSource)
      .pipe(
        switchMap(baseConfig =>
          forkJoin({
            baseConfig: of(baseConfig),
            baseShape: this.configService.resolveShapeData(baseConfig.layerName),
            // Every child layer this map brings in, from all three sources
            // (LayerFileLists/LayerAPIURL/LayerInlineJSON), resolved and
            // concatenated into one list — the "union" — then each mapped to
            // the same { config, shape } shape staticLayerResults already
            // used before this layer-file mechanism existed, so
            // rebuildMap()/buildMap()/getLayerTree() need zero changes.
            staticLayers: forkJoin([
              appConfig.layerFileSources.length
                ? forkJoin(
                    appConfig.layerFileSources.map(source =>
                      this.configService.resolve<LayerFileEnvelope>(source).pipe(
                        // A single missing/broken LayerFileLists file used
                        // to take the WHOLE map down with it — forkJoin
                        // errors the instant any one of its inner
                        // observables errors, and the outer .subscribe()
                        // below has no error handler, so the success
                        // callback (baseConfig/mapOptions/everything) just
                        // never ran, leaving the page blank with only an
                        // HTTP 404 in the console to explain why. Catching
                        // per-source here means one bad file reports
                        // itself loudly (via the existing toast mechanism,
                        // same as the missing-layerConfig guard below) and
                        // gets dropped, while every other file/layer still
                        // loads normally.
                        catchError(() => {
                          this.reportLayerProblem(
                            `layer file "${source.url}" not found — skipping it`,
                            "Check the file exists at that path, or fix the spelling of this name in LayerFileLists."
                          );
                          return of(null);
                        })
                      )
                    )
                  )
                : of([] as (LayerFileEnvelope | null)[]),
              appConfig.layerApiUrl
                ? this.configService.resolve<LayerFileEnvelope[]>({ source: "api", url: appConfig.layerApiUrl }).pipe(
                    // Same reasoning as the LayerFileLists catchError above.
                    catchError(() => {
                      this.reportLayerProblem(
                        `layer API "${appConfig.layerApiUrl}" failed to load — skipping it`,
                        "Check LayerAPIURL is reachable and returns a valid LayerFileEnvelope[] response."
                      );
                      return of([] as LayerFileEnvelope[]);
                    })
                  )
                : of([] as LayerFileEnvelope[]),
              of(appConfig.layerInlineJSON ?? [])
            ]).pipe(
              map(([fileLayers, apiLayers, inlineLayers]) =>
                [...fileLayers, ...apiLayers, ...inlineLayers]
                  // A failed LayerFileLists fetch (caught above) leaves a
                  // `null` placeholder here, already reported at the catch
                  // site — just drop it silently. A layer file/API entry
                  // with no `layerConfig` (e.g. a shape file that only
                  // ever needed `shapeData` for the MAIN layer's own
                  // resolveShapeData() lookup, mistakenly reused here as a
                  // LayerFileLists/LayerAPIURL/LayerInlineJSON entry) has
                  // nothing to build a LayerTarget from — report it once
                  // and drop it rather than crash the whole map load on
                  // `envelope.layerConfig.parentLayerName` below.
                  .filter((envelope): envelope is LayerFileEnvelope => {
                    if (!envelope) {
                      return false;
                    }
                    if (!envelope.layerConfig) {
                      this.reportLayerProblem(
                        `layer entry has no "layerConfig" (layerName unknown) — skipping it. This field is only optional for the MAIN/base layer's own shape file.`,
                        "Add a layerConfig object (with at least layerName) to this entry's file/API/inline JSON."
                      );
                      return false;
                    }
                    return true;
                  })
                  .map(envelope => ({
                    config: {
                      ...envelope.layerConfig,
                      // Defaults to nesting under the base layer in the filter
                      // popup — the envelope's OWN value (set directly inside
                      // its own file/API response/inline block) always wins.
                      parentLayerName: envelope.layerConfig.parentLayerName ?? baseConfig.layerName,
                      participateInFilter: envelope.layerConfig.participateInFilter ?? true,
                      // appConfig.defaultSelectedLayerNames (LayersDefaultSelected),
                      // when set, OVERRIDES the envelope's own `selected` —
                      // it's an explicit "only these start checked" list for
                      // the whole map, not a per-layer default. Unset leaves
                      // the envelope's own `selected` (or true) in charge.
                      // Matched via slugifyLayerFileName() on BOTH sides —
                      // same normalization LayerFileLists already uses to
                      // resolve a name to its file (lowercase, punctuation
                      // collapsed to "-") — so "sogl"/"Sogl"/"SOGL" and
                      // "Sub Surface"/"sub-surface" all match regardless of
                      // case/spacing, instead of the exact-string match this
                      // used to require (confirmed live: a case mismatch
                      // between LayersDefaultSelected and the layer's own
                      // layerConfig.layerName silently left it unchecked,
                      // with nothing in the UI to explain why).
                      selected: appConfig.defaultSelectedLayerNames
                        ? appConfig.defaultSelectedLayerNames.some(
                            name => slugifyLayerFileName(name) === slugifyLayerFileName(envelope.layerConfig.layerName)
                          )
                        : envelope.layerConfig.selected
                    },
                    // Present + non-null shapeData => a real boundary; omitted
                    // => a points/groups layer (MOL-style), synthesized here —
                    // see LayerFileEnvelope's own comment.
                    shape: envelope.shapeData ?? EMPTY_PLACEHOLDER_SHAPE
                  }))
              )
            )
          })
        )
      )
      .subscribe({
        next: ({ baseConfig, baseShape, staticLayers }) => {
        // "simple" is a config-only alias for "shape" — lets a host write
        // the friendlier name in baseMapType/availableBaseMapTypes without
        // the internal baseMapType type (and every comparison against it,
        // e.g. isTileBaseMapType()) ever needing to know about it. Normalize
        // it here, once, right as the config arrives, so everything
        // downstream (this.mapStyle, the builder, setBaseMapType()) only
        // ever sees "shape".
        if ((baseConfig.baseMapType as string) === "simple") {
          baseConfig.baseMapType = "shape";
        }
        // NXMapConfigService.resolveShapeData() already console.errors a
        // missing shape file on its own (it has no access to this
        // component's warning list) — only ever meaningful for a "shape"
        // base map (a tile main layer, osm/satellite, never had a shape
        // file to begin with, so baseShape being undefined there is
        // normal, not a problem). Surfaced here, where baseShape is
        // already in scope, instead of threading it through the service.
        if ((baseConfig.baseMapType ?? "shape") === "shape" && !baseShape) {
          this.reportLayerProblem(
            `no shape file found for the main layer "${baseConfig.layerName}" — it will have no visible boundary`,
            `Add a shape file at assets/nx-map/layers/${slugifyLayerFileName(baseConfig.layerName)}.json, or set this layer's baseMapType to "osm"/"satellite" instead.`
          );
        }
        this.baseConfig = baseConfig;
        this.baseShape = baseShape;
        this.coordinatePickerEnabled = baseConfig.coordinatePickerEnabled ?? false;
        this.staticLayerResults = staticLayers;
        this.staticLayerGroupsOriginal = staticLayers.map((s: { config: MapConfig; shape: any }) => s.config.groups ?? []);
        // The config's OWN zoomFactor — tuned for whatever raster tile view
        // it was written for (e.g. 5, to frame Oman in OSM/satellite tiles).
        // setMapStyle() below temporarily overwrites baseConfig.zoomFactor
        // to 1 while "shape" is active (shape's own auto-fit needs
        // Syncfusion's "no extra zoom" baseline to take effect — see
        // NXMapBuilderService.buildBaseMapFields()'s own comment); this is
        // what it restores when swapping back to a tile style.
        this.configuredZoomFactor = baseConfig.zoomFactor;
        // Comma-separated, order-preserving, unknown/duplicate values
        // dropped — falls back to all three (default order) when unset or
        // when nothing in it survives the filter. "simple" is accepted here
        // too (same config-only alias for "shape" as above).
        const parsedOptions = (baseConfig.availableBaseMapTypes ?? "")
          .split(",")
          .map(v => (v.trim().toLowerCase() === "simple" ? "shape" : v.trim().toLowerCase()))
          .filter((v, i, arr): v is "shape" | "osm" | "satellite" => (v === "shape" || v === "osm" || v === "satellite") && arr.indexOf(v) === i);
        this.baseMapTypeOptions = parsedOptions.length ? parsedOptions : ["shape", "osm", "satellite"];
        // tooltipTemplate can be set on the main layer OR any static child
        // layer (MOL is a static layer under "oman", not the main layer
        // itself — see MapConfig.tooltipTemplate's own comment, now
        // updated to reflect this) — first one found wins, main layer
        // checked first. Entirely optional now — see
        // deriveTooltipTemplate()'s own comment for what actually decides
        // the tooltip's tile list when this is unset (or doesn't already
        // cover every metric id the data mentions).
        this.staticTooltipTemplate =
          baseConfig.tooltipTemplate ?? staticLayers.map((s: { config: MapConfig }) => s.config.tooltipTemplate).find((t: any) => !!t);
        // nxAppConfig.tooltipFormat (RawLayerNode.TooltipFormat — see its
        // own comment) sits one level below the per-layer
        // staticTooltipTemplate above but above DEFAULT_TOOLTIP_TEMPLATE's
        // hardcoded fallback — deriveTooltipTemplate() already falls
        // through to DEFAULT_TOOLTIP_TEMPLATE.columns whenever
        // staticTooltipTemplate itself is unset, so folding tooltipFormat's
        // own columns/layout into staticTooltipTemplate HERE (only for
        // whichever field staticTooltipTemplate doesn't already set) is
        // what makes it the actual middle tier without deriveTooltipTemplate
        // needing to know about nxAppConfig at all.
        if (this.nxAppConfig.tooltipFormat) {
          this.staticTooltipTemplate = {
            columns: this.staticTooltipTemplate?.columns ?? this.nxAppConfig.tooltipFormat.columns ?? DEFAULT_TOOLTIP_TEMPLATE.columns,
            layout: this.staticTooltipTemplate?.layout ?? this.nxAppConfig.tooltipFormat.layout,
            items: this.staticTooltipTemplate?.items ?? []
          };
        }
        this.applyDateFormat();
        // No records yet at initial load — this renders whatever the
        // static config alone provides (or nothing, if it doesn't set one
        // either), same "empty until a circular chart fetch actually happens" state
        // as before deriveTooltipTemplate() existed.
          this.applyTooltipTemplate([]);
          this.rebuildMap();
        },
        // Reported live risk (never actually reproduced — every individual
        // fetch this chain makes already has its own catchError, see
        // above): if something upstream of all of those somehow still
        // throws (a genuinely unexpected failure, not one of the already-
        // handled missing-file cases), this used to have no error handler
        // at all — the whole map silently never finished loading, with
        // nothing in the UI to explain why. This is the same "any config
        // issue needs to show up as a warning" backstop the per-source
        // catchError calls above already provide for their own known
        // failure cases.
        error: () => {
          this.reportLayerProblem(
            "map configuration failed to load — check the browser console for details",
            "Check MainLayerSettings is valid JSON, and the browser console for the actual underlying error."
          );
        }
      });
  }

  // Reacts to the circularChartSelection @Input changing (see ngOnChanges above) —
  // fired whenever an external circular chart/category panel selects or deselects a
  // metric card, via the host binding its own selection state down through
  // NxMapCollectionComponent (see app.component.ts/nx-map-collection.
  // component.ts). This component still has no idea what a "circular chart" is
  // beyond MapCircularChartSelection's shape. Every marker stays visible on the map
  // at all times, with its normal hover tooltip, whether or not anything is
  // selected — nothing here ever creates a marker or hides one, except the
  // brand-new unanchored points a fetch can introduce (see
  // applyMetricSelection() below).
  //
  // circularChartSelection.selectedId is a metric id — no longer any metric a point
  // statically carries (see MapPoint's own history: metrics used to be
  // baked into config JSON; that was app-specific and has been removed).
  // Every reading now comes from nxAppConfig.dataApiUrl, fetched
  // fresh on every click. `slices`/`allIds` are unused here — they only
  // exist on MapCircularChartSelection for shape-parity with CircularChartSelectionEvent.
  // A null/unset circularChartSelection, or one with selectedId: null, clears
  // every group's activeMetricId/activeMetricValues (and any unanchored
  // points from the previous selection) with no fetch at all.
  private applyCircularChartSelectionChange(): void {
    // See loadMap()'s own comment on why an in-flight subscription needs
    // to be unsubscribed rather than just left to resolve on its own —
    // same reasoning here: a clear, or a new selection, supersedes
    // whatever the PREVIOUS selection's own fetch is still doing, and this
    // component being destroyed mid-fetch (ngOnDestroy() below) must not
    // leave it running either.
    this.metricOverlaySubscription?.unsubscribe();
    // Reported live: no visible way to tell a metric-overlay fetch hit
    // problems (a bad MarkerId/LayerId, a missing DataAPIURL, ...) short
    // of opening devtools — reportDataOverlayProblem() already
    // console.error()s and toasts each one, but a toast is gone in 2.5s.
    // metricOverlayProblems collects them for the warning icon
    // (warningBtnRight, see mapProblems' own comment) to surface
    // persistently, cleared here at the START of every new
    // selection/clear — same "supersedes whatever the previous selection
    // left behind" reasoning as applyMetricSelection(selectedId, [])
    // below, so a fresh click's own warnings don't sit mixed in with a
    // past selection's. layerProblems is deliberately NOT touched here —
    // see its own comment for why those persist across selections.
    this.metricOverlayProblems = [];
    this.warningPanelOpen = false;
    const selectedId = this.circularChartSelection?.selectedId ?? null;
    if (!selectedId) {
      this.metricOverlayLoading = false;
      // loadMetricOnStart configured -> a deselect/clear falls back to the
      // SAME default overlay the map started with, not to nothing —
      // reported live: with it left at applyMetricSelection(null, [])
      // unconditionally (the only behavior before this branch existed),
      // clicking a chart then unchecking it again wiped the map back to
      // blank instead of back to loadMetricOnStartIfConfigured()'s own
      // default, even though that config flag is what says "empty
      // selection" should mean "the default overlay", not "nothing".
      // loadMetricOnStartIfConfigured() itself stays a one-time,
      // first-`loaded`-only call (a Reset/style-switch rebuild firing
      // `loaded` again must not re-trigger IT) — this is a SEPARATE call
      // site, deliberately with no such guard of its own, since a genuine
      // deselect needs to re-run the fetch every time it happens, not
      // just once ever.
      //
      // hasLoadedMetricOnStart ALSO gates this call specifically (not
      // just loadMetricOnStartIfConfigured() itself) — Angular's own
      // ngOnChanges fires with circularChartSelection present in
      // `changes` on this component's very FIRST change-detection cycle
      // too, even though its value is null (every bound @Input counts as
      // "changed" the first time, regardless of value) — confirmed live
      // this landed here BEFORE onMapLoaded() ever ran for real, racing
      // an early/premature loadDefaultMetricOverlay() call against the
      // real one and corrupting the on-load marker count (1 instead of
      // the correct 6) rather than a genuine deselect ever happening.
      // Requiring hasLoadedMetricOnStart already true restricts this
      // fallback to AFTER the map has actually finished its one real
      // initial load — exactly what "a deselect after a real load"
      // requires anyway, since a click can't happen before the map
      // exists.
      //
      // this.nxAppConfig?. — NOT a plain this.nxAppConfig. (confirmed
      // live this threw "Cannot read properties of undefined (reading
      // 'loadMetricOnStart')"): nxAppConfig is declared `!: NXMapAppConfig`
      // (a definite-assignment assertion, not a real default) and isn't
      // actually assigned until THIS SAME ngOnChanges run reaches
      // loadMap() further down — but changes["circularChartSelection"] is
      // checked FIRST, so on the very first ngOnChanges call (see
      // hasLoadedMetricOnStart's own comment on why that call reaches
      // here at all) nxAppConfig is still genuinely undefined at this
      // exact line. An uncaught exception here aborted the rest of that
      // change-detection cycle, which is what actually produced the
      // wrong on-load marker count (1 instead of 6), not a race with
      // onMapLoaded()'s own fetch as first suspected. this.nxAppConfig
      // (a few lines up, line ~495) already established this exact
      // guarded-access pattern elsewhere in this same method.
      //
      // No fetch on a deselect, though: the default overlay is the SAME
      // empty-metricId request the start load already made, so its answer
      // (defaultOverlayRecords — usually empty) is re-applied as is. Only
      // when that start fetch never finished (superseded by an early click)
      // is it fetched again here.
      const useDefault = !!this.nxAppConfig?.loadMetricOnStart && this.hasLoadedMetricOnStart;
      if (useDefault && !this.defaultOverlayRecords) {
        this.loadDefaultMetricOverlay();
      } else {
        this.applyMetricSelection(null, useDefault ? this.defaultOverlayRecords ?? [] : []);
      }
      return;
    }
    const url = this.nxAppConfig.dataApiUrl;
    if (!url) {
      this.reportDataOverlayProblem(
        `circular chart "${selectedId}" selected but no DataAPIURL is configured for this map`,
        "Set DataAPIURL on this map's own COMPONENT_NX_MAP configuration."
      );
      return;
    }
    // Clears whatever the PREVIOUS selection's own fetch last put on the
    // map — same null-selection clear the no-selectedId branch above uses —
    // BEFORE this new fetch even starts, not just once it resolves.
    // Confirmed live: without this, clicking TVP then BSW while BSW's own
    // fetch is still in flight (or fails outright) left TVP's overlay
    // markers/labels sitting on the map indefinitely, since the only place
    // that ever called applyMetricSelection() again was the NEXT
    // successful `next` callback — a failed/slow fetch never got there.
    // `selectedId` stays whatever this NEW click's own id is (not null) so
    // the tooltip template/activeMetricId bookkeeping already reflects the
    // metric now being fetched, even though there's no data for it yet.
    this.applyMetricSelection(selectedId, []);
    this.metricOverlayLoading = true;
    this.metricOverlaySubscription = this.configService.loadDataOverlay(url, selectedId).subscribe({
      next: records => {
        this.metricOverlayLoading = false;
        // A real backend returning something that isn't a JSON array (an
        // error object, a wrapped {data: [...]} envelope, an empty
        // string body, ...) still resolves as a normal HTTP success —
        // Angular's HttpClient only trusts the declared response TYPE,
        // it never validates the actual shape at runtime. Without this,
        // that reaches applyMetricSelection()'s own records.forEach()
        // straight into a raw "records.forEach is not a function"
        // exception instead of a reportable warning.
        if (!Array.isArray(records)) {
          this.reportDataOverlayProblem(
            `circular chart "${selectedId}" fetched a metric overlay response that isn't a JSON array`,
            "Check the API returns a plain JSON array of records, not a wrapped object or an error body."
          );
          this.applyMetricSelection(selectedId, []);
          return;
        }
        this.applyMetricSelection(selectedId, records);
      },
      error: () => {
        this.metricOverlayLoading = false;
        this.reportDataOverlayProblem(
          `circular chart "${selectedId}" failed to fetch its metric overlay data`,
          "Check that DataAPIURL is reachable and returns a valid response for this request."
        );
      }
    });
  }

  // Guards ONLY the very first automatic call (from onMapLoaded()) — same
  // "first `loaded` only, not every rebuild" restriction
  // scheduleLoadSettleResize() already uses (its own comment explains why
  // that matters): a Reset/style-switch/circular-chart-click rebuild
  // firing `loaded` again must not re-trigger the ON-LOAD call a second
  // time. loadDefaultMetricOverlay() itself (below) has NO such guard —
  // applyCircularChartSelectionChange()'s own deselect/clear branch calls
  // it directly, every time a deselect happens, not just once ever.
  private hasLoadedMetricOnStart = false;
  // The default overlay's records (loadDefaultMetricOverlay()'s answer),
  // kept so a deselect re-applies them instead of fetching again.
  private defaultOverlayRecords: MetricOverlayRecord[] | null = null;

  private loadMetricOnStartIfConfigured(): void {
    if (this.hasLoadedMetricOnStart || !this.nxAppConfig.loadMetricOnStart) {
      return;
    }
    this.hasLoadedMetricOnStart = true;
    this.loadDefaultMetricOverlay();
  }

  // See NXMapAppConfig.loadMetricOnStart's own comment — fetches
  // dataApiUrl with metricId sent EMPTY (not omitted), same request
  // shape/endpoint a real circular chart click already uses
  // (NXMapConfigService.loadDataOverlay()), just with nothing selected.
  // Two call sites: loadMetricOnStartIfConfigured() (the initial,
  // one-time load) and applyCircularChartSelectionChange()'s own
  // deselect/clear branch (every time, no one-time guard here) — both
  // ultimately mean "show the default overlay", just reached differently.
  private loadDefaultMetricOverlay(): void {
    const url = this.nxAppConfig.dataApiUrl;
    if (!url) {
      this.reportDataOverlayProblem(
        "loadMetricOnStart is enabled but no DataAPIURL is configured for this map",
        "Set DataAPIURL on this map's own COMPONENT_NX_MAP configuration, or turn off LoadMetricOnStart."
      );
      return;
    }
    this.metricOverlayLoading = true;
    this.metricOverlaySubscription = this.configService.loadDataOverlay(url, "").subscribe({
      next: records => {
        this.metricOverlayLoading = false;
        if (!Array.isArray(records)) {
          this.reportDataOverlayProblem(
            "loadMetricOnStart's own fetch returned a response that isn't a JSON array",
            "Check that DataAPIURL returns a plain JSON array of records, not a wrapped object or an error body."
          );
          return;
        }
        this.defaultOverlayRecords = records;
        // selectedId: null — nothing was actually clicked, this is the
        // default overlay, not any one circular chart's own selection. A
        // real click afterward runs applyCircularChartSelectionChange()
        // as normal and simply overwrites this with its own selection.
        this.applyMetricSelection(null, records);
      },
      error: () => {
        this.metricOverlayLoading = false;
        this.reportDataOverlayProblem(
          "loadMetricOnStart's own fetch failed",
          "Check that DataAPIURL is reachable and returns a valid response for this request."
        );
      }
    });
  }

  // Recursively collects every MapPoint.id in a layer's own ORIGINAL
  // groups (including nested MapPoint.points children — see its own
  // comment on why those exist) — the id universe applyMetricSelection()
  // checks a record's markerId against for THIS layer. Keyed by the
  // lowercased id (value: that point's own ORIGINAL-cased id) so a
  // record's markerId can be matched case-insensitively (e.g. "MAF"
  // resolving to config's own "maf" — mol.json's own ids are already
  // inconsistently cased, "maf"/"ns" vs "Nizwa"/"HW"/"ALG") while every
  // downstream consumer (MapGroup.activeMetricValues, MapPoint.
  // tooltipMetrics, etc.) still gets keyed by the point's real id exactly
  // as authored — see applyMetricSelection()'s own `.get(...)` resolve
  // step below for where that canonical id comes back out.
  private collectPointIds(groups: MapGroup[]): Map<string, string> {
    const ids = new Map<string, string>();
    const visit = (points: MapPoint[]) => {
      for (const p of points) {
        if (p.id) {
          ids.set(p.id.toLowerCase(), p.id);
        }
        if (p.points?.length) {
          visit(p.points);
        }
      }
    };
    groups.forEach(g => visit(g.markerConfig?.points ?? []));
    return ids;
  }

  // The wire shape (MetricOverlayRecord.Tooltip.ComponentList) carries no
  // explicit metric id of its own, just a human Label ("API", "BS&W", ...)
  // — this derives a stable key from it (lowercased, every run of
  // non-alphanumeric characters collapsed to one "_", leading/trailing "_"
  // trimmed) for everywhere a metric id is actually needed: MapPoint.
  // tooltipMetrics' own keys, NXMapBuilderService's tooltipMetricKeys/
  // v_<key> template field names, and deriveTooltipTemplate()'s own
  // TooltipTemplateItem.metricId. Two components sharing the exact same
  // Label always resolve to the same tile/key, same as the old free-form
  // object's own keys already guaranteed by construction.
  private static slugifyMetricId(label: string): string {
    return label
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");
  }

  // Converts MetricOverlayRecord.Tooltip.ComponentList into the keyed
  // Record<string, PointMetric> MapPoint.tooltipMetrics/NXMapBuilderService.
  // toMarker() already expect — one entry per component, keyed by
  // slugifyMetricId(Label). A component with no Label at all (nothing to
  // key it by) is dropped; Value is coerced to a number the same way
  // buildSlices() in the circular-chart transform already does for its own
  // API's string-typed YValue. Returns undefined for an empty/absent
  // ComponentList, same as leaving tooltipMetrics unset entirely.
  private static toTooltipMetrics(tooltip: MetricOverlayTooltip | undefined): Record<string, PointMetric> | undefined {
    const entries = (tooltip?.ComponentList ?? [])
      .filter((c): c is TooltipComponentEntry & { Label: string } => !!c.Label)
      .map((c): [string, PointMetric] => [
        NxMapDemoComponent.slugifyMetricId(c.Label),
        {
          value: Number(c.Value) || 0,
          unit: c.Unit,
          color: c.Color,
          label: c.Label,
          date: c.Date,
          // c.Limit !== undefined (not just truthy) — a real Limit of 0 is
          // still a real threshold to show, same "presence, not truthiness"
          // guard toPointMetric()'s own Value2/Value3 coercion already uses.
          limit: c.Limit !== undefined ? Number(c.Limit) || 0 : undefined,
          // Same tolerant Value/Limit coercion as this entry's own
          // Value/Limit above, per history point — see PointMetric.
          // history's own comment.
          history: c.History?.map(h => ({
            date: h.Date,
            value: Number(h.Value) || 0,
            limit: h.Limit !== undefined ? Number(h.Limit) || 0 : undefined
          }))
        }
      ]);
    return entries.length ? Object.fromEntries(entries) : undefined;
  }

  // Tooltip.Columns is a real field on the wire shape (see
  // MetricOverlayTooltip's own comment) — pulls it straight out for
  // MapPoint.tooltipColumns, this record's own point's per-point column
  // override. See that field's own comment: undefined here just leaves the
  // point on the map-wide default, same as before this existed.
  private static toTooltipColumns(tooltip: MetricOverlayTooltip | undefined): number | undefined {
    return typeof tooltip?.Columns === "number" ? tooltip.Columns : undefined;
  }

  // Tooltip.Template is the per-point tile-STYLE override MetricOverlayTooltip's
  // own comment anticipated ("add a Template field here the same way if a
  // future API needs that back") — same role as Columns above, just for
  // MapPoint.tooltipLayout instead of tooltipColumns: a CSS class name
  // (e.g. "nibras", "compact", "template2" — see TOOLTIP_TILE_LAYOUTS'
  // sibling .mtt-layout-* rules in nx-map-demo.component.scss) scoping
  // this ONE point's own tooltip to a different named layout than the
  // map-wide default, without needing a static MapConfig.tooltipTemplate/
  // RawTooltipFormat change to do it. Undefined here just leaves the
  // point on the map-wide default, same as before this existed.
  private static toTooltipLayout(tooltip: MetricOverlayTooltip | undefined): string | undefined {
    return typeof tooltip?.Template === "string" && tooltip.Template ? tooltip.Template : undefined;
  }

  // Converts a matched/anchored MetricOverlayRecord's own reading (its
  // Value/Unit/... — the ONE active metric this whole fetch is
  // about, independent of its separate Tooltip.ComponentList snapshot) into
  // the internal (lowercase) PointMetric shape MapGroup.activeMetricValues
  // and NXMapBuilderService.toMetricOverlayMarker() already expect — the
  // single boundary where this wire record's own PascalCase casing gets
  // left behind. Value is coerced to a number the same tolerant way
  // toTooltipMetrics() already does for ComponentList's own Value.
  private static toPointMetric(record: MetricOverlayRecord): PointMetric {
    return {
      value: Number(record.Value) || 0,
      unit: record.Unit,
      value2: record.Value2 !== undefined ? Number(record.Value2) || 0 : undefined,
      unit2: record.Unit2,
      value3: record.Value3 !== undefined ? Number(record.Value3) || 0 : undefined,
      unit3: record.Unit3,
      label: record.Label,
      color: record.Color,
      shape: record.Shape,
      textColor: record.TextColor,
      showInfo: record.ShowInfo
    };
  }

  // console.error + a visible toast (existing mechanism, already used for
  // marker/shape click confirmations) — one bad MetricOverlayRecord is
  // loud but never blocks the rest of the array from still plotting.
  // `hint` (optional — omit where there's no concrete fix to point at) is
  // a short "how to actually fix this" suggestion shown alongside the
  // problem itself in the warning panel, not just what went wrong.
  private reportDataOverlayProblem(reason: string, hint?: string): void {
    const message = `[NXMap] Metric overlay: ${reason}.`;
    console.error(message);
    this.showToast(message);
    // "Metric overlay: " prefix (not the console/toast message's own
    // "[NXMap] " bracket, which is console-specific noise) — the warning
    // panel now mixes this with layerProblems in one list (see
    // mapProblems' own comment), so each entry needs to say which kind of
    // problem it is on its own.
    this.metricOverlayProblems = [...this.metricOverlayProblems, { message: `Metric overlay: ${reason}.`, hint }];
  }

  // Same console.error + toast mechanism as reportDataOverlayProblem()
  // (including its own optional `hint`), for problems found while
  // building the static layer list itself (as opposed to a metric
  // overlay record) — currently just the missing-layerConfig guard in
  // loadMap().
  private reportLayerProblem(reason: string, hint?: string): void {
    const message = `[NXMap] Layer: ${reason}.`;
    console.error(message);
    this.showToast(message);
    this.layerProblems = [...this.layerProblems, { message: `Layer: ${reason}.`, hint }];
  }

  // Fixed id/name for the synthetic group applyMetricSelection() maintains
  // on every layer — holds whichever of this click's records ended up
  // "unanchored" (no resolving markerId, plotted fresh from their own
  // lat/long instead). Always present (even empty) so a layer's own group
  // COUNT never changes click to click, only this one group's contents —
  // same "never destabilize Syncfusion's own bookkeeping" reasoning
  // buildLayers()'s own comment on `visible: true` documents for layers
  // themselves.
  private static readonly METRIC_OVERLAY_GROUP_ID = "__metric_overlay__";

  // Shared by applyCircularChartSelectionChange()'s clear (selectedId: null, no
  // fetch needed) and the fetched-response path — matches each
  // MetricOverlayRecord to (or plots it as a new point on) a layer, then
  // stamps activeMetricId/activeMetricValues onto every layer's groups,
  // deriving from each layer's own ORIGINAL groups snapshot
  // (staticLayerGroupsOriginal / baseConfig.groups, which rebuildMap()
  // never mutates) so a second selection never builds on top of the
  // previous one's stamped fields or accumulates old unanchored points.
  //
  // Matching rules per record — deliberately NOT a fallback chain anymore:
  // giving a layerId commits a record to an EXACT match on that one layer,
  // it never silently falls through to plotting a new point elsewhere.
  // 1. layerId given but doesn't match any known layer -> error, record
  //    skipped. (unchanged)
  // 2. layerId given AND matches a known layer -> markerId MUST resolve to
  //    an existing point on THAT layer. Resolves -> anchor: the existing
  //    point gets this reading as an overlay. Doesn't resolve (missing, or
  //    just doesn't match anything on that layer) -> error, record
  //    skipped — this used to silently create a new point on that layer
  //    instead; it no longer does, so a mistyped/wrong markerId next to a
  //    real layerId always surfaces as an error rather than quietly
  //    plotting a duplicate.
  // 3. layerId omitted (null/undefined) -> no existing-point search at all
  //    (a bare markerId with no layerId used to be matched against EVERY
  //    layer; it no longer is) — always a brand-new point instead, using
  //    `id` (or markerId, or an auto-generated one) as its own identity,
  //    added to the last static/fixed layer (fallbackTarget below), which
  //    Syncfusion actually gives native marker DOM to under any base-map
  //    style (see fallbackTarget's own comment) — provided latitude/
  //    longitude are present; missing those is still an error (nothing to
  //    plot).
  private applyMetricSelection(selectedId: string | null, records: MetricOverlayRecord[]): void {
    if (!this.baseConfig) {
      return;
    }
    // Rebuilds the tooltip's tile list/DOM template from THIS fetch's own
    // records before anything below stamps tooltipMetrics onto any point —
    // see deriveTooltipTemplate()'s own comment. A clear (selectedId: null,
    // records: []) collapses the tooltip back to whatever the static
    // config alone provides, same as the very first pre-fetch paint.
    this.applyTooltipTemplate(records);
    interface LayerTarget {
      name: string;
      groupsOriginal: MapGroup[];
      // Lowercased id -> that point's own original-cased id — see
      // collectPointIds()'s own comment.
      pointIds: Map<string, string>;
      // Keyed by the point's own canonical id — the FULL matched wire
      // record, not just the one active metric's reading, so applyToGroup()
      // can also reach each match's own `.Tooltip` for the point's
      // always-on hover tooltip (converted to internal shapes on the way
      // out — see toPointMetric()/toTooltipMetrics()), not just its single
      // active-metric value/status.
      anchored: Record<string, MetricOverlayRecord>;
      unanchored: { point: MapPoint; record: MetricOverlayRecord }[];
    }
    const toTarget = (name: string, groupsOriginal: MapGroup[]): LayerTarget => ({
      name,
      groupsOriginal,
      pointIds: this.collectPointIds(groupsOriginal),
      anchored: {},
      unanchored: []
    });
    const targets: LayerTarget[] = [
      toTarget(this.baseConfig.layerName, this.baseConfig.groups ?? []),
      ...this.staticLayerResults.map((s, i) => toTarget(s.config.layerName, this.staticLayerGroupsOriginal[i] ?? []))
    ];
    const mainTarget = targets[0];
    // The LAST target (declared-order) that already has at least one real,
    // config-authored point of its own (t.pointIds.size > 0) — deliberately
    // NOT just targets[targets.length - 1]. NXMapBuilderService.buildLayers()
    // stable-sorts marker-bearing layers to paint in their ORIGINAL declared
    // order (main first, unchanged), so whichever ALREADY-marker-bearing
    // layer is declared last is the one Syncfusion actually gives native
    // marker DOM to under a raster tile ("osm"/"satellite") base map —
    // every earlier marker-bearing layer silently gets none (confirmed
    // live: MOL). Confirmed live the naive "just take the last target"
    // version breaks this: appending ad hoc points to a layer that had NO
    // points of its own (e.g. a trailing marker-less static layer) makes
    // THAT layer newly marker-bearing, which — being declared after MOL —
    // then steals the native-render slot MOL relied on, so MOL's own real
    // markers (maf, Nizwa, ...) silently lose their native SVG too. Picking
    // the last layer that's marker-bearing INDEPENDENT of our own addition
    // guarantees we're riding along on a layer whose paint-order standing
    // our own points can't perturb. Falls back to mainTarget only when NO
    // static layer has any points at all.
    const fallbackTarget = [...targets].reverse().find(t => t.pointIds.size > 0) ?? mainTarget;

    records.forEach((record, i) => {
      if (record.LayerId) {
        // Case-insensitive, same reasoning as the MarkerId lookup below —
        // a real API's LayerId value isn't guaranteed to match this map's
        // own configured layerName casing exactly (e.g. "Mol"/"mol" vs
        // "MOL").
        const namedTarget = targets.find(t => t.name.toLowerCase() === record.LayerId?.toLowerCase());
        if (!namedTarget) {
          this.reportDataOverlayProblem(
            `LayerId "${record.LayerId}" doesn't match any known layer (MarkerId: ${record.MarkerId ?? "—"})`,
            `Check LayerId matches one of this map's configured layer names exactly (case-insensitive): ${targets.map(t => t.name).join(", ")}.`
          );
          return;
        }
        // Case-insensitive lookup (collectPointIds()'s own comment) —
        // `canonicalId` comes back in the point's own original casing
        // regardless of how record.MarkerId was cased, so `anchored`
        // below stays keyed exactly the way every downstream consumer
        // (MapGroup.activeMetricValues, MapPoint.tooltipMetrics, ...)
        // already expects.
        const canonicalId = record.MarkerId ? namedTarget.pointIds.get(record.MarkerId.toLowerCase()) : undefined;
        if (!canonicalId) {
          this.reportDataOverlayProblem(
            `MarkerId "${record.MarkerId ?? "—"}" doesn't match any existing point on layer "${record.LayerId}"`,
            "Check MarkerId matches an existing point's id on that layer (case-insensitive), or add Latitude/Longitude to this record to plot it as a new point instead."
          );
          return;
        }
        namedTarget.anchored[canonicalId] = record;
        return;
      }
      if (record.Latitude !== undefined && record.Longitude !== undefined) {
        const id = record.Id ?? record.MarkerId ?? `metric-overlay-${i}`;
        fallbackTarget.unanchored.push({
          // Shape/Color/Width/Height forwarded straight from the record —
          // see MetricOverlayRecord's own comment — so one ad hoc point can
          // override the group's theme-derived style (buildOverlayGroup()
          // below) same as any config-authored point already can; omitted
          // when the record doesn't set them, which just inherits the
          // group's theme like every other ad hoc point.
          point: {
            id,
            latitude: record.Latitude,
            longitude: record.Longitude,
            name: record.Name ?? record.MarkerId,
            shape: record.Shape,
            color: record.Color,
            width: record.Width,
            height: record.Height,
            tooltipMetrics: NxMapDemoComponent.toTooltipMetrics(record.Tooltip),
            tooltipColumns: NxMapDemoComponent.toTooltipColumns(record.Tooltip),
            tooltipLayout: NxMapDemoComponent.toTooltipLayout(record.Tooltip)
          },
          record
        });
        return;
      }
      this.reportDataOverlayProblem(
        `record has no LayerId and no Latitude/Longitude to plot (MarkerId: ${record.MarkerId ?? "—"})`,
        "Add LayerId to match an existing point, or add Latitude/Longitude to plot this record as a brand-new point."
      );
    });

    // Also rebuilds this group's OWN points (a shallow clone, never
    // mutating g.markerConfig.points — same "always derive from the
    // original snapshot" rule as groupsOriginal itself), stamping each
    // matched point's tooltipMetrics from its own record's `Tooltip.
    // ComponentList` — independent of `selectedId`/hasMetric below, which
    // only ever govern the SEPARATE on-map overlay label/color for the one
    // active metric. A point with no match this round (or a record with no
    // `Tooltip` of its own) keeps whatever tooltipMetrics it already had —
    // starts undefined, same as before this existed.
    const applyToGroup = (g: MapGroup, anchored: Record<string, MetricOverlayRecord>): MapGroup => {
      // Whether real matched data exists, NOT `!!selectedId` (tried
      // first/originally) — those two used to always agree (a real clear
      // always paired selectedId: null with records: [], so `anchored`
      // was empty either way; a real click always paired a real
      // selectedId with whatever records it found), so gating on
      // selectedId read as equivalent and cost nothing extra. That
      // invariant broke the moment loadMetricOnStartIfConfigured() started
      // calling this with a real, non-empty `anchored` but selectedId:
      // null (nothing was actually clicked, this is a load-time default) —
      // confirmed live: markers fetched correctly on load but never got
      // their metric COLOR/values applied, only a real click afterward
      // did, despite both requests returning identical mock data. Basing
      // this purely on whether there's an actual match fixes the load
      // case without changing the click/clear cases at all (their own
      // `anchored` was always empty/non-empty in lockstep with selectedId
      // regardless).
      const hasMetric = (g.markerConfig?.points ?? []).some(p => p.id && anchored[p.id] !== undefined);
      const points = g.markerConfig?.points;
      const markerConfig =
        points && points.some(p => p.id && anchored[p.id]?.Tooltip)
          ? {
              ...g.markerConfig,
              points: points.map(p =>
                p.id && anchored[p.id]?.Tooltip
                  ? {
                      ...p,
                      tooltipMetrics: NxMapDemoComponent.toTooltipMetrics(anchored[p.id].Tooltip),
                      tooltipColumns: NxMapDemoComponent.toTooltipColumns(anchored[p.id].Tooltip),
                      tooltipLayout: NxMapDemoComponent.toTooltipLayout(anchored[p.id].Tooltip)
                    }
                  : p
              )
            }
          : g.markerConfig;
      const activeMetricValues = hasMetric
        ? Object.fromEntries(Object.entries(anchored).map(([id, r]) => [id, NxMapDemoComponent.toPointMetric(r)]))
        : null;
      return { ...g, markerConfig, activeMetricId: hasMetric ? selectedId : null, activeMetricValues };
    };
    // hostGroupsOriginal is the layer's own real, config-authored groups
    // (e.g. MOL's "mol" group) — its markerConfig.style (shape/color/
    // width/height) is reused verbatim for this ad hoc group's own base
    // marker, rather than falling back to the layer's theme, so an ad hoc
    // point renders visually IDENTICAL to maf/Nizwa/etc. on the same
    // layer (confirmed live: MOL's own points get their small 6x6 circle
    // size from ITS group's style, not from its theme, which defaults to
    // 24x24 — matching only the theme wouldn't have matched the actual
    // marker size). Falls back to no explicit style (theme-derived) only
    // when the host layer has no group with its own style at all — e.g.
    // the main layer, mainTarget's own edge case when there's no static
    // layer to host on at all.
    const buildOverlayGroup = (entries: LayerTarget["unanchored"], hostGroupsOriginal: MapGroup[]): MapGroup => ({
      id: NxMapDemoComponent.METRIC_OVERLAY_GROUP_ID,
      name: "Metric Overlay",
      visible: true,
      markerConfig: {
        style: hostGroupsOriginal.find(g => g.markerConfig?.style)?.markerConfig?.style,
        points: entries.map(e => e.point)
      },
      activeMetricId: entries.length ? selectedId : null,
      activeMetricValues: entries.length
        ? Object.fromEntries(entries.map(e => [e.point.id as string, NxMapDemoComponent.toPointMetric(e.record)]))
        : null
    });
    const rebuildGroups = (t: LayerTarget): MapGroup[] => [
      ...t.groupsOriginal.map(g => applyToGroup(g, t.anchored)),
      buildOverlayGroup(t.unanchored, t.groupsOriginal)
    ];

    this.baseConfig = { ...this.baseConfig, groups: rebuildGroups(mainTarget) };
    this.staticLayerResults = this.staticLayerResults.map((s, i) => ({ ...s, config: { ...s.config, groups: rebuildGroups(targets[i + 1]) } }));
    this.rebuildMap();
  }

  // Shared by the initial load and applyMetricSelection(): recombines
  // whatever's currently in baseConfig/staticLayerResults into the
  // MapConfig[] + shapeDataByLayer the builder expects, then rebuilds
  // mapOptions and the filter tree from scratch. A full buildMap() (not just
  // builder.refresh()) is needed here because a metric selection changing
  // groups can add/remove whole groups, not just flip visibility on existing
  // ones.
  //
  // render() at the end is NOT optional here: reassigning mapOptions gives
  // Angular a new object reference for [layers], but Syncfusion's own
  // internal marker/shape rendering doesn't reliably redraw from an @Input
  // change alone — removed groups' markers were confirmed to linger on the
  // map (while correctly disappearing from the filter tree) until some
  // unrelated click happened to run an Angular change-detection cycle that
  // Syncfusion's own zoom-refresh path also depends on (see onZoomComplete()
  // above for the same class of issue). Every OTHER mutation path here
  // (toggleGroup/toggleHeading/toggleLayer/toggleLeaf) already calls
  // render() for exactly this reason — rebuildMap() was the one path that
  // didn't. render() itself already guards on `this.mapInstance` being set,
  // so this is a safe no-op on the very first call from ngOnChanges (before
  // ngAfterViewInit has run).
  private rebuildMap(): void {
    if (!this.baseConfig) {
      return;
    }
    // builder.buildMap() below always rebuilds zoomSettings from
    // this.baseConfig's own configured zoomFactor (see NXMapBuilderService.
    // buildZoom()) — the SAME "back to configured baseline" reset
    // applyBaseMapStyle() does for Reset/a style switch, just via a
    // different path (this one doesn't destroy/recreate <ejs-maps>, only
    // reassigns mapOptions). Confirmed live: clicking a circular chart after
    // zooming in visibly snaps the MAP back to its configured zoom, but
    // (before this fix) left the font/icon-size CSS vars and
    // NXMapBuilderService.markerScaleFactor stuck at their last zoomed
    // value, same class of bug applyBaseMapStyle() already had — see its
    // own comment for the full reasoning. Uses this.mapStyle AS IT
    // CURRENTLY STANDS (not yet reassigned a few lines down) — this path
    // never changes the base map style itself, only groups/markers, so the
    // pre-rebuild value is still the correct one for this rebuild too.
    // setMarkerScaleFactor(1) has to run before builder.buildMap() below
    // (not after) — buildMap() is what actually calls toMarker() fresh for
    // every marker, same ordering requirement as onZoomComplete()'s own
    // comment on this.
    const resetBaseline = this.mapStyle === "shape" ? 1 : this.configuredZoomFactor;
    this.updateMarkerLabelScale(resetBaseline, resetBaseline);
    this.builder.setMarkerScaleFactor(1);

    // this.baseConfig MUST be first — NXMapBuilderService.initialize()
    // always treats configs[0] as the main/base layer, purely positionally
    // (see MapConfig's own comment); there's no isMainLayer flag to set
    // here anymore. Ad hoc metric-overlay points (see
    // applyMetricSelection()'s own comment on fallbackTarget) ride along on
    // an existing static layer's own groups rather than a dedicated layer
    // of their own — no extra config entry needed here for them at all.
    this.configs = [this.baseConfig, ...this.staticLayerResults.map(s => s.config)];

    const shapeDataByLayer: Record<string, any> = {
      [this.baseConfig.layerName]: this.baseShape
    };
    this.staticLayerResults.forEach(s => {
      shapeDataByLayer[s.config.layerName] = s.shape;
    });

    // Every layer/group comes back fully checked (buildMap()'s default) —
    // a reload is a full reset, not a merge with whatever was previously
    // toggled.
    this.mapOptions = this.builder.buildMap(this.configs, shapeDataByLayer, this.nxAppConfig.theme);
    this.layerTree = this.builder.getLayerTree();
    this.mapStyle = this.builder.getBaseMapType() ?? "shape";
    // Coordinate picking isn't supported in "shape" mode (see
    // dropCoordinatePin()'s own comment) — a full rebuild already
    // regenerates mapOptions.layers[0].markerSettings from scratch,
    // dropping any pin the manual overlay added, but the toggle's own
    // active/highlighted state wouldn't otherwise turn itself back off.
    if (this.mapStyle === "shape") {
      this.coordinatePickerActive = false;
    }
    this.render();
  }

  // Shape/Map/Satellite option click handler (from the base-map dropdown) —
  // swaps the main layer's base map style at runtime, then closes the
  // dropdown the same way picking an option from a native <select> would.
  //
  // triggerSettleZoomCycle() below, scoped to switching TO "shape"
  // specifically — resetToConfiguredView()'s own comment previously
  // reasoned this cycle was unneeded here ("style-switch rebuilds...
  // don't exhibit this"), but that was never actually confirmed for THIS
  // specific path; reported live in the real host integration (this
  // demo never reproduces the bug at all — see triggerSettleZoomCycle()'s
  // own comment) that switching osm/satellite -> shape via this exact
  // dropdown left the map's content scrolled up inside its container
  // (Musandam cut off), the identical symptom Reset/first-load already
  // had this fix for — clicking Reset immediately afterward corrected it,
  // confirming it's the same stale-transform issue, just reached from a
  // dropdown pick this time instead of Reset. Scoped to landing on
  // "shape" only (not every style switch) since the underlying bug itself
  // is shape-base-map-only (see triggerSettleZoomCycle()'s own comment) —
  // switching to osm/satellite has no reason to need this. Same 400ms
  // delay/shared resetSettleResizeTimer resetToConfiguredView() uses, so
  // a Reset click and a dropdown pick landing close together cancel each
  // other's pending cycle rather than both firing.
  setMapStyle(style: "shape" | "osm" | "satellite"): void {
    this.basemapPanelOpen = false;
    if (this.mapStyle === style || !this.baseConfig) {
      return;
    }
    this.applyBaseMapStyle(style);
    if (style === "shape") {
      clearTimeout(this.resetSettleResizeTimer);
      this.resetSettleResizeTimer = setTimeout(() => {
        this.triggerSettleZoomCycle();
      }, 400);
    }
  }

  // Shared by setMapStyle() and resetToConfiguredView() (the toolbar Reset
  // button) — both ultimately need the main layer rebuilt with a correct
  // centerPosition/zoomFactor for `style`, whether that's a genuine style
  // CHANGE or just re-applying the CURRENT one (Reset).
  //
  // Fully destroys and recreates the <ejs-maps> element (via the mapVisible
  // toggle below) rather than just feeding a rebuilt mapOptions into the
  // EXISTING component instance — confirmed live (DOM/network inspection,
  // not just visual) that Angular's own @Input diffing for a changed
  // zoomSettings/centerPosition/layers combination does NOT reliably reset
  // Syncfusion's internal tile zoom bookkeeping (tileZoomLevel etc.):
  // switching to Map/Satellite after Shape kept loading OpenStreetMap tiles
  // at zoom level 1 (Shape's own leftover baseline) instead of the config's
  // zoomFactor: 5, even though mapOptions.zoomSettings.zoomFactor itself was
  // correctly 5, and even calling Syncfusion's own refresh()
  // (destroy+internal-render) on the SAME instance didn't fix it either.
  // Recreating the element from scratch forces exactly the code path a
  // first page load already takes — confirmed correct — with no leftover
  // internal state from whatever style was active before.
  //
  // Trade-off: like any other rebuildMap() call (e.g. applyMetricSelection()),
  // this resets every layer/group/item back to fully checked — any filter
  // toggles the user made before switching style (or hitting Reset) are not
  // preserved.
  private applyBaseMapStyle(style: "shape" | "osm" | "satellite"): void {
    if (!this.baseConfig) {
      return;
    }
    // Set for the whole destroy/recreate cycle below, cleared a bit after
    // the fresh <ejs-maps> element's own initial render completes
    // (onMapLoaded()) — see its own comment for why onZoomComplete()'s
    // tile-center-preserving fix needs to stay out of the way here.
    // Cancelling any pending clear from a PREVIOUS cycle too, in case the
    // user re-triggers this (another style switch, or Reset again) before
    // that one's own delayed clear fired.
    clearTimeout(this.suppressZoomCenterOverrideTimer);
    this.suppressZoomCenterOverride = true;

    this.baseConfig.baseMapType = style;
    // NXMapBuilderService.buildZoom() always forces zoomFactor 1 for a
    // "shape" main layer regardless of config, so nothing to do for that
    // case here — only restoring the config's own configuredZoomFactor
    // (tuned for raster tiles) for a tile style needs this explicit
    // mutation, since buildZoom() takes a tile layer's zoomFactor directly
    // from config. Applied unconditionally (not just on an actual style
    // CHANGE) so Reset also corrects any drift — e.g. a manual zoom/pan
    // done since the style was last (re)applied.
    if (style !== "shape") {
      this.baseConfig.zoomFactor = this.configuredZoomFactor;
    }

    // This destroy/recreate cycle bypasses onZoomComplete() entirely — it
    // never fires here, so nothing else resets updateMarkerLabelScale()'s
    // own CSS vars (--marker-label-font-size/--marker-icon-size) or
    // NXMapBuilderService.markerScaleFactor back to baseline. Confirmed
    // live: clicking Reset after zooming in left the label font/marker
    // size stuck at their last (zoomed) value even though the map itself
    // correctly zoomed back out — only a genuine +/- click afterward
    // recomputed them correctly, since that's the only other path that
    // touches either. The view this rebuild lands on always has a KNOWN
    // zoom (1 for shape, this.configuredZoomFactor for a tile style — same
    // two branches onZoomComplete() itself picks between), so resetting
    // straight to that baseline (zoomFactor === baselineZoom => 1x/no
    // growth) is exact, not a guess. setMarkerScaleFactor(1) specifically
    // has to run BEFORE rebuildMap() below (not after) — it's read by
    // toMarker() the moment buildMarkerPoints() rebuilds every marker's own
    // width/height for this fresh style/Reset.
    const resetBaseline = style === "shape" ? 1 : this.configuredZoomFactor;
    this.updateMarkerLabelScale(resetBaseline, resetBaseline);
    this.builder.setMarkerScaleFactor(1);

    this.mapVisible = false;
    setTimeout(() => {
      this.rebuildMap();
      this.mapVisible = true;
    });
  }

  toggleBasemapPanel(): void {
    this.basemapPanelOpen = !this.basemapPanelOpen;
  }

  toggleWarningPanel(): void {
    this.warningPanelOpen = !this.warningPanelOpen;
  }

  // Whether a group has anything to expand at all — drives groupEntryTpl's
  // choice between a <details> (with its disclosure arrow) and a plain
  // no-arrow row for a group whose markers/polygons/circles/lines are all
  // empty.
  // groupEntryTpl is only ever instantiated for a group groupShown() already
  // let through (see layerNodeTpl), so by the time this runs the group HAS
  // opted into the filter tree — this purely decides expandable-with-leaves
  // vs plain single row, same as before childrenParticipateInFilter existed.
  groupHasLeaves(entry: GroupEntry): boolean {
    return this.groupLeaves(entry).length > 0;
  }

  // Whether a group's own row appears in the filter tree AT ALL — governed
  // by MapGroup.childrenParticipateInFilter (default false/unset). A group
  // that doesn't opt in is already fully covered by its layer's own
  // checkbox (toggleLayer()/setLayerTreeVisibility() cascade to it exactly
  // the same either way — this is a pure display filter), so showing a
  // redundant group-name row underneath just duplicates the layer's own
  // label for no benefit — e.g. MOL's "mol" group ("Main Oil Line") nested
  // under the already-named "MOL" layer. Only a group explicitly opted in
  // gets its own row (and, per groupHasLeaves() above, its own leaves).
  groupShown(entry: GroupEntry): boolean {
    return entry.group.childrenParticipateInFilter === true;
  }

  // Angular template expressions can't contain an inline arrow function
  // (`h.groups.some(e => groupShown(e))` in *ngIf throws NG5002: "Bindings
  // cannot contain assignments" — its parser misreads `=>`), so this is
  // factored out to a plain method call instead.
  headingHasShownGroup(heading: HeadingNode): boolean {
    return heading.groups.some(e => this.groupShown(e));
  }

  // Whether a layer node has anything to expand at all (a shown group,
  // heading with at least one shown group, nested child layer, or shape
  // feature) — drives layerNodeTpl's choice between a <details> and a plain
  // no-arrow row. A layer whose only groups are all opted OUT of the filter
  // tree (childrenParticipateInFilter false/unset) renders as a plain row
  // too, same as one with no groups at all — there'd be nothing to expand
  // into.
  layerHasContent(layer: LayerTreeNode): boolean {
    return (
      layer.groups.some(e => this.groupShown(e)) ||
      layer.headings.some(h => h.groups.some(e => this.groupShown(e))) ||
      layer.children.length > 0 ||
      layer.shapeFeatures.length > 0 ||
      layer.shapeFeatureGroups.length > 0
    );
  }

  // Tri-state checkbox status shared by every parent level in the filter
  // tree (group/heading/layer). "checked" means everything under this node
  // is currently visible, "unchecked" means none of it is, and
  // "indeterminate" means some but not all — the standard checkbox-tree
  // convention, and what makes toggling a single leaf item show up as a
  // partial check on its group, and that group's partial state bubble up
  // through any heading and up to the layer itself.
  private groupLeaves(entry: GroupEntry): { visible?: boolean }[] {
    return [...entry.markers, ...entry.polygons, ...entry.circles, ...entry.lines];
  }

  // Case-insensitive substring match against the current search box text;
  // an empty search matches everything, so the tree renders in full when
  // the box is blank.
  matchesSearch(label: string): boolean {
    const query = this.filterText.trim().toLowerCase();
    return !query || (label || "").toLowerCase().includes(query);
  }

  // A group "matches" if its own name matches, or ANY of its leaves do —
  // whichever leaves matched are what actually render (see the leaf-level
  // *ngIf="matchesSearch(...)" in groupEntryTpl); this just decides whether
  // the group's own row (and its ancestor chain, below) stays in the tree
  // at all while a search is active.
  groupMatchesSearch(entry: GroupEntry): boolean {
    if (!this.filterText.trim()) {
      return true;
    }
    if (this.matchesSearch(entry.group.name)) {
      return true;
    }
    return (
      entry.markers.some(m => this.matchesSearch(m.name || "Marker")) ||
      entry.polygons.some(p => this.matchesSearch(p.name || "Polygon")) ||
      entry.circles.some(c => this.matchesSearch(c.name || "Circle")) ||
      entry.lines.some((_l, i) => this.matchesSearch(`Line ${i + 1}`))
    );
  }

  headingMatchesSearch(heading: HeadingNode): boolean {
    if (!this.filterText.trim()) {
      return true;
    }
    return this.matchesSearch(heading.heading) || heading.groups.some(e => this.groupMatchesSearch(e));
  }

  // Recurses into nested child layers too, so e.g. searching "Musandam"
  // keeps the Oman node (its parent) in the tree even though "Musandam"
  // isn't in Oman's own name.
  layerMatchesSearch(layer: LayerTreeNode): boolean {
    if (!this.filterText.trim()) {
      return true;
    }
    return (
      this.matchesSearch(layer.displayName) ||
      layer.groups.some(e => this.groupMatchesSearch(e)) ||
      layer.headings.some(h => this.headingMatchesSearch(h)) ||
      layer.children.some(c => this.layerOrRegionMatchesSearch(c)) ||
      layer.shapeFeatures.some(f => this.matchesSearch(f.name)) ||
      layer.shapeFeatureGroups.some(g => this.matchesSearch(g.region) || g.features.some(f => this.matchesSearch(f.name)))
    );
  }

  // Type guard exposed to the template (bound methods work in *ngIf,
  // imported free functions don't) — distinguishes a LayerRegionNode from
  // a LayerTreeNode wherever both can appear side by side (layerTree's root
  // list, or a layer's own `children`).
  isRegionNode(item: LayerTreeNode | LayerRegionNode): item is LayerRegionNode {
    return isLayerRegionNode(item);
  }

  // Dispatches search-matching to layerMatchesSearch() or a region's own
  // name/contents, for a list that can hold either kind of node.
  layerOrRegionMatchesSearch(item: LayerTreeNode | LayerRegionNode): boolean {
    if (!this.isRegionNode(item)) {
      return this.layerMatchesSearch(item);
    }
    if (!this.filterText.trim()) {
      return true;
    }
    return this.matchesSearch(item.region) || item.layers.some(l => this.layerOrRegionMatchesSearch(l));
  }

  // Tri-state checkbox for a LayerRegionNode — same combineStates()
  // convention as every other parent level, derived purely from its
  // layers' own state (a region has no visibility of its own). Recurses
  // into any nested LayerRegionNode (a "PDO Assets.North"-style path),
  // same as layerOrRegionMatchesSearch() above.
  layerRegionState(region: LayerRegionNode): "checked" | "unchecked" | "indeterminate" {
    return this.combineStates(region.layers.map(l => (this.isRegionNode(l) ? this.layerRegionState(l) : this.layerState(l))));
  }

  // Cascades show/hide to every layer inside the region, however deeply
  // nested — same "click an indeterminate/unchecked folder -> select
  // all" convention as toggleHeading()/toggleShapeFeatureGroup().
  toggleLayerRegion(region: LayerRegionNode): void {
    const shouldShow = this.layerRegionState(region) !== "checked";
    this.setRegionTreeVisibility(region, shouldShow);
    this.builder.refresh(this.mapOptions);
    this.render();
  }

  // Visits every LEAF layer inside a region, however deeply nested
  // through intermediate folders (a "PDO Assets.North"-style path) —
  // shared by setLayerTreeVisibility()'s own nested-region cascade
  // (tree-state only) and setRegionTreeVisibility() below (which also
  // pushes each leaf's actual builder-level visibility), so the two
  // don't drift apart on how they walk the nesting.
  private forEachRegionLeaf(region: LayerRegionNode, fn: (leaf: LayerTreeNode) => void): void {
    region.layers.forEach(item => (this.isRegionNode(item) ? this.forEachRegionLeaf(item, fn) : fn(item)));
  }

  // Cascade for toggleLayerRegion() specifically: unlike
  // setLayerTreeVisibility()'s own nested-region handling (tree state
  // only — see its comment), a region checkbox click IS the direct
  // toggle target, so it also has to push each affected leaf's actual
  // builder-level visibility, same as toggleLayer() does for a single
  // layer.
  private setRegionTreeVisibility(region: LayerRegionNode, visible: boolean): void {
    this.forEachRegionLeaf(region, layer => {
      if (layer.isMainLayer) {
        return;
      }
      this.setLayerTreeVisibility(layer, visible);
      this.builder.setLayerVisible(layer.layerIndex, visible);
    });
  }

  private combineStates(states: ("checked" | "unchecked" | "indeterminate")[]): "checked" | "unchecked" | "indeterminate" {
    if (!states.length || states.every(s => s === "checked")) {
      return "checked";
    }
    if (states.every(s => s === "unchecked")) {
      return "unchecked";
    }
    return "indeterminate";
  }

  // A group whose own `visible` is false is fully unchecked regardless of
  // its leaves' own flags — none of them render while the group itself is
  // off. Otherwise, checked/unchecked/indeterminate reflects exactly which
  // of its markers/polygons/circles/lines are currently visible.
  groupState(entry: GroupEntry): "checked" | "unchecked" | "indeterminate" {
    if (entry.group.visible === false) {
      return "unchecked";
    }
    const leaves = this.groupLeaves(entry);
    if (!leaves.length) {
      return "checked";
    }
    return this.combineStates(leaves.map(l => (l.visible !== false ? "checked" : "unchecked")));
  }

  headingState(heading: HeadingNode): "checked" | "unchecked" | "indeterminate" {
    return this.combineStates(heading.groups.map(e => this.groupState(e)));
  }

  layerState(layer: LayerTreeNode): "checked" | "unchecked" | "indeterminate" {
    if (!layer.visible) {
      return "unchecked";
    }
    const states = [
      ...layer.groups.map(e => this.groupState(e)),
      ...layer.headings.map(h => this.headingState(h)),
      ...layer.children.map(c => (this.isRegionNode(c) ? this.layerRegionState(c) : this.layerState(c))),
      ...layer.shapeFeatures.map(f => (f.visible ? "checked" : "unchecked") as "checked" | "unchecked"),
      ...layer.shapeFeatureGroups.map(g => this.shapeFeatureGroupState(g))
    ];
    return this.combineStates(states);
  }

  private setGroupVisibility(entry: GroupEntry, visible: boolean): void {
    entry.group.visible = visible;
    this.groupLeaves(entry).forEach(l => {
      l.visible = visible;
    });
  }

  private setLayerTreeVisibility(layer: LayerTreeNode, visible: boolean): void {
    layer.visible = visible;
    layer.groups.forEach(entry => this.setGroupVisibility(entry, visible));
    layer.headings.forEach(heading => heading.groups.forEach(entry => this.setGroupVisibility(entry, visible)));
    layer.children.forEach(child => {
      if (this.isRegionNode(child)) {
        this.forEachRegionLeaf(child, l => this.setLayerTreeVisibility(l, visible));
      } else {
        this.setLayerTreeVisibility(child, visible);
      }
    });
    layer.shapeFeatures.forEach(feature => {
      feature.visible = visible;
      this.builder.setShapeFeatureVisible(layer.layerIndex, feature.index, visible);
    });
    layer.shapeFeatureGroups.forEach(group =>
      group.features.forEach(feature => {
        feature.visible = visible;
        this.builder.setShapeFeatureVisible(layer.layerIndex, feature.index, visible);
      })
    );
  }

  // Turns a layer's own master `visible` flag (the thing that actually
  // controls whether Syncfusion draws its shape/boundary at all — separate
  // from the checkbox's DISPLAYED state, which is purely computed from its
  // descendants) back ON whenever something under it becomes visible again
  // while the shape itself was off — otherwise the newly-checked item stays
  // invisible with no feedback. Deliberately one-directional: unchecking
  // every leaf/group under a layer does NOT hide the shape here — that's
  // the only way to see a region's boundary on its own with no
  // markers/polygons/lines drawn, and forcing the shape off too would make
  // that impossible. Explicitly unchecking the layer's OWN checkbox
  // (toggleLayer()) is the only thing that hides the shape. The main layer
  // is exempt — hiding it would leave nothing for every other layer to
  // render against (same guard as toggleLayer()).
  private syncLayerVisibility(layer: LayerTreeNode): void {
    if (layer.isMainLayer || layer.visible) {
      return;
    }
    const anyVisible = [
      ...layer.groups.map(e => this.groupState(e)),
      ...layer.headings.map(h => this.headingState(h)),
      ...layer.children.map(c => (this.isRegionNode(c) ? this.layerRegionState(c) : this.layerState(c))),
      ...layer.shapeFeatures.map(f => (f.visible ? "checked" : "unchecked") as "checked" | "unchecked"),
      ...layer.shapeFeatureGroups.map(g => this.shapeFeatureGroupState(g))
    ].some(s => s !== "unchecked");

    if (anyVisible) {
      layer.visible = true;
      this.builder.setLayerVisible(layer.layerIndex, true);
    }
  }

  // Checking a group that's currently unchecked/indeterminate shows every
  // leaf under it; checking a fully-checked group hides everything under
  // it instead — same "click an indeterminate checkbox -> select all"
  // convention used at every level here. Either way, syncLayerVisibility()
  // keeps the layer's own master flag matching whatever's left checked.
  toggleGroup(entry: GroupEntry, layer: LayerTreeNode): void {
    const shouldShow = this.groupState(entry) !== "checked";
    this.setGroupVisibility(entry, shouldShow);
    this.syncLayerVisibility(layer);
    this.builder.refresh(this.mapOptions);
    this.render();
  }

  // Shared by every toggleable heading node in the filter popup — cascades
  // to every group (and each of THEIR leaves) nested under it, not just the
  // groups' own `visible` flag, so unchecking a heading really does clear
  // every leaf underneath it rather than leaving stale per-leaf flags that
  // would resurface the next time the heading is checked back on.
  toggleHeading(heading: HeadingNode, layer: LayerTreeNode): void {
    const shouldShow = this.headingState(heading) !== "checked";
    heading.groups.forEach(entry => this.setGroupVisibility(entry, shouldShow));
    this.syncLayerVisibility(layer);
    this.builder.refresh(this.mapOptions);
    this.render();
  }

  // Hides/shows the whole layer (shape + everything in it), cascading the
  // same show/hide down through every group/heading/nested-child-layer
  // under it. The main layer is excluded — every other layer's
  // groups/markers render relative to it, so turning it off would leave the
  // map with nothing at all. The checkbox is already [disabled] for it;
  // this guard covers the case where [disabled] doesn't stop the click
  // event itself from firing.
  toggleLayer(layer: LayerTreeNode): void {
    if (layer.isMainLayer) {
      return;
    }
    const shouldShow = this.layerState(layer) !== "checked";
    this.setLayerTreeVisibility(layer, shouldShow);
    this.builder.setLayerVisible(layer.layerIndex, shouldShow);
    this.builder.refresh(this.mapOptions);
    this.render();
  }

  // Test-only handler for the layer panel's theme <select> — lets you try
  // any theme on a layer live, without touching config JSON. "" (the
  // "Inherit" option) maps to undefined, same as a layer that never set
  // MapConfig.theme at all — it'll fall back through the same
  // group -> layer -> app-wide -> "default" cascade as before.
  onLayerThemeChange(layer: LayerTreeNode, value: string): void {
    const themeName = value || undefined;
    this.builder.setLayerTheme(layer.layerIndex, themeName);
    layer.themeName = themeName;
    this.builder.refresh(this.mapOptions);
    this.render();
  }

  // A single leaf's own visible flag is independent of its group's/layer's,
  // EXCEPT that checking a leaf ON also turns its parent group back on, and
  // syncLayerVisibility() keeps the layer's own master flag matching
  // whatever's left checked either way (on when this was the first thing
  // checked back on, off when this was the last thing left visible).
  // One row per shapeData feature (e.g. Al Wusta's "Lekhwair Cluster"),
  // toggled independently of the rest of the layer — unchecking one filters
  // just that feature out of what's sent to Syncfusion (see
  // NXMapBuilderService.visibleShapeData()), same "gone, not just dimmed"
  // behavior as unchecking a group leaf.
  toggleShapeFeature(feature: ShapeFeatureEntry, layer: LayerTreeNode): void {
    feature.visible = !feature.visible;
    this.builder.setShapeFeatureVisible(layer.layerIndex, feature.index, feature.visible);
    this.syncLayerVisibility(layer);
    this.builder.refresh(this.mapOptions);
    this.render();
  }

  // Tri-state checkbox for a ShapeFeatureGroupNode (e.g. "Al Wusta North"
  // bucketing "Lekhwair Cluster") — same convention as groupState()/
  // headingState() above.
  shapeFeatureGroupState(group: ShapeFeatureGroupNode): "checked" | "unchecked" | "indeterminate" {
    return this.combineStates(group.features.map(f => (f.visible ? "checked" : "unchecked")));
  }

  // Checking an indeterminate/unchecked region shows every feature under
  // it; checking a fully-checked one hides them all — same convention as
  // toggleGroup()/toggleHeading() above.
  toggleShapeFeatureGroup(group: ShapeFeatureGroupNode, layer: LayerTreeNode): void {
    const shouldShow = this.shapeFeatureGroupState(group) !== "checked";
    group.features.forEach(feature => {
      feature.visible = shouldShow;
      this.builder.setShapeFeatureVisible(layer.layerIndex, feature.index, shouldShow);
    });
    this.syncLayerVisibility(layer);
    this.builder.refresh(this.mapOptions);
    this.render();
  }

  toggleLeaf(item: { visible?: boolean }, group: MapGroup, layer: LayerTreeNode): void {
    const shouldShow = !(item.visible !== false);
    item.visible = shouldShow;
    if (shouldShow) {
      group.visible = true;
    }
    this.syncLayerVisibility(layer);
    this.builder.refresh(this.mapOptions);
    this.render();
  }

  onMarkerClick(args: IMarkerClickEventArgs): void {
    const graphic = this.builder.resolveMarkerClick(args as any);
    if (!graphic) {
      return;
    }
    console.log(`You selected ${graphic.groupName}`, graphic);
    this.showToast(`You clicked "${graphic.object.name || "Item"}" in "${graphic.groupName}"`);
  }

  onMapClick(args: any): void {
    const graphic = this.builder.resolveClickedGraphic(args.target);
    if (!graphic) {
      if (this.coordinatePickerActive) {
        this.dropCoordinatePin(args);
      }
      return;
    }
    console.log(`You selected ${graphic.groupName}`, graphic);
    this.showToast(`You clicked "${graphic.object.name || "Item"}" in "${graphic.groupName}"`);
  }

  toggleCoordinatePicker(): void {
    // "shape" mode never resolves a coordinate (see dropCoordinatePin()'s
    // own comment) — the template already disables the button then, but
    // this guards the same rule against a click landing anyway (e.g. a
    // disabled attribute not fully suppressing every input path).
    if (this.mapStyle === "shape") {
      return;
    }
    this.coordinatePickerActive = !this.coordinatePickerActive;
    if (!this.coordinatePickerActive) {
      this.clearCoordinatePin();
    }
  }

  // UNVERIFIED live: getTileGeoLocation() is Syncfusion's own pixel->geo
  // conversion, already confirmed working for a TILE (osm/satellite) main
  // layer elsewhere in this file (onZoomComplete()'s own correction) —
  // whether it also returns a meaningful location for a "shape" main
  // layer hasn't been confirmed against a real render. args.clientX/
  // clientY are read defensively (a couple of likely field names) since
  // Syncfusion's own (click) args shape for <ejs-maps> isn't documented
  // here beyond the .target field resolveClickedGraphic() already uses.
  private dropCoordinatePin(args: any): void {
    if (!this.mapInstance) {
      return;
    }
    const inst = this.mapInstance as any;
    const hostRect = (this.elRef.nativeElement.querySelector(".map-container") as HTMLElement | null)?.getBoundingClientRect();
    const clientX = args.clientX ?? args.pageX ?? args.originalEvent?.clientX;
    const clientY = args.clientY ?? args.pageY ?? args.originalEvent?.clientY;
    if (!hostRect || typeof clientX !== "number" || typeof clientY !== "number") {
      this.showToast("Couldn't read click position for coordinate picking.");
      return;
    }
    if (typeof inst.getTileGeoLocation !== "function") {
      this.showToast("Coordinate picking isn't available on this map instance.");
      return;
    }
    const geo = inst.getTileGeoLocation(clientX - hostRect.left, clientY - hostRect.top);
    if (!geo || geo.latitude == null || geo.longitude == null) {
      this.showToast("Couldn't resolve a coordinate for that click — try Map/Satellite mode.");
      return;
    }
    this.setCoordinatePin(geo.latitude, geo.longitude);
    const label = `Lat ${geo.latitude.toFixed(5)}, Lng ${geo.longitude.toFixed(5)}`;
    // Clipboard API needs a secure context (https, or localhost) and can
    // reject (permissions, insecure origin) — the toast still lands
    // either way, just without "— copied" appended, rather than the
    // whole pick silently failing over a clipboard permission issue.
    if (navigator.clipboard?.writeText) {
      navigator.clipboard
        .writeText(`${geo.latitude}, ${geo.longitude}`)
        .then(() => this.showToast(`${label} — copied to clipboard`))
        .catch(() => this.showToast(label));
    } else {
      this.showToast(label);
    }
  }

  // Adds (replacing any previous one) a single temporary marker directly
  // onto mapOptions.layers[0]'s own markerSettings array — deliberately
  // bypassing NXMapBuilderService entirely, since this is a throwaway
  // dev-tool overlay, not real map data: it never needs to survive a
  // config reload, and doesn't touch anything builder.refresh() would
  // need to know about. mapInstance.refresh() alone (Syncfusion's own
  // native repaint, not the builder's) is what actually picks up this
  // manual mapOptions.layers mutation, same as every other Angular-bound
  // @Input change to <ejs-maps>. A LATER real builder.refresh() call
  // (any layer toggle, circular chart click, etc.) rebuilds markerSettings from
  // the builder's own canonical state and silently drops this pin along
  // with it — acceptable for a temporary marker, but worth knowing if it
  // unexpectedly disappears after some other interaction.
  private readonly coordinatePinFlag = "__coordinatePin";

  private setCoordinatePin(latitude: number, longitude: number): void {
    if (!this.mapOptions?.layers?.length) {
      return;
    }
    const pinEntry = {
      [this.coordinatePinFlag]: true,
      visible: true,
      animationDuration: 0,
      dataSource: [{ latitude, longitude, name: `Lat ${latitude.toFixed(5)}, Lng ${longitude.toFixed(5)}` }],
      shape: "Pentagon",
      fill: "#ff3d00",
      height: 16,
      width: 16,
      latitudeValuePath: "latitude",
      longitudeValuePath: "longitude",
      tooltipSettings: { visible: true, valuePath: "name" }
    };
    this.mapOptions.layers = this.mapOptions.layers.map((layer: any, i: number) =>
      i === 0
        ? { ...layer, markerSettings: [...(layer.markerSettings ?? []).filter((m: any) => !m[this.coordinatePinFlag]), pinEntry] }
        : layer
    );
    this.mapInstance.refresh();
  }

  private clearCoordinatePin(): void {
    if (!this.mapOptions?.layers?.length) {
      return;
    }
    this.mapOptions.layers = this.mapOptions.layers.map((layer: any) => ({
      ...layer,
      markerSettings: (layer.markerSettings ?? []).filter((m: any) => !m[this.coordinatePinFlag])
    }));
    if (this.mapInstance) {
      this.mapInstance.refresh();
    }
  }

  // Fires on a click landing on ANY layer's raw shapeData feature (not
  // gated by any per-layer setting — Syncfusion dispatches this for every
  // shape click regardless), so scoping to just the intended features
  // (e.g. Al Wusta's "Lekhwair"/"Qarn Alam" clusters) happens entirely in
  // resolveSelectedShapeName()'s own matching — a click on, say, Oman's or
  // MOL's shape just won't match anything there and this is a no-op.
  // Toast only, deliberately no zoom or shape restyling — see
  // resolveSelectedShapeName()'s own comment for why both were dropped
  // (Syncfusion's native selectionSettings border proved unreliable, and a
  // click-driven zoomByPosition() conflicted with interactive wheel-zoom).
  onShapeSelected(args: any): void {
    const featureName = this.builder.resolveSelectedShapeName(args?.shapeData);
    if (featureName) {
      this.showToast(`"${featureName}"`);
    }
  }

  // On-screen equivalent of the console.log above — shows briefly near the
  // top of the map, then clears itself. Re-triggering (another click before
  // the timer fires) restarts the timer rather than stacking multiple
  // pending clears, so the message always stays up for a full 2.5s from the
  // MOST RECENT click.
  private toastTimer: ReturnType<typeof setTimeout> | undefined;

  showToast(message: string): void {
    clearTimeout(this.toastTimer);
    this.toastMessage = message;
    this.toastTimer = setTimeout(() => {
      this.toastMessage = null;
    }, 2500);
  }

  // Two rapid successive toggles (e.g. unchecking two layers back to back,
  // faster than this 200ms delay) used to each schedule their own
  // independent setTimeout -> mapInstance.refresh() call here — two
  // overlapping Syncfusion refreshes firing close together were confirmed
  // live to corrupt which rendered DOM group ends up matching which
  // "_LayerIndex_<n>" mid-rebuild, so syncLayerDomVisibility() (keyed off
  // that same id) could end up hiding the WRONG layer — one that was never
  // toggled at all. Same class of issue onZoomComplete() below already
  // guards against for continuous scroll-zooming; clearing any pending
  // timer before scheduling a new one here means only the LATEST toggle's
  // refresh ever actually fires, once things have settled, instead of two
  // stacking up.
  private renderTimer: ReturnType<typeof setTimeout> | undefined;

  private render(): void {
    if (this.mapInstance) {
      clearTimeout(this.renderTimer);
      this.renderTimer = setTimeout(() => {
        this.mapInstance.refresh();
        // Lines are redrawn (new <path> elements) on every refresh — the
        // draw-in animation needs re-applying each time, not just on the
        // very first load.
        this.syncLayerDomVisibility();
        this.scheduleZOrderRetry();
        // Corrects the label font/icon-size CSS vars against whatever zoom
        // Syncfusion ACTUALLY ended up at after this refresh, rather than
        // assuming one — confirmed live this matters: rebuildMap() (every
        // circular-chart selection change) resets mapOptions.zoomSettings
        // back to the configured baseline and this file used to just assume
        // that meant the LIVE view reset too, forcing the CSS vars back to
        // baseline unconditionally. But re-clicking an already-selected
        // chart (deselect + reselect) was seen to leave the map's own live
        // zoom UNCHANGED (still zoomed in) while that blind reset still
        // fired, leaving the font stuck small even though the map itself
        // stayed zoomed — the same "Syncfusion's own zoomSettings binding
        // doesn't reliably resync its live view" unreliability documented
        // elsewhere in this file (applyBaseMapStyle()'s own comment), just
        // hit through this render() path instead. Reading the real live
        // value here — same expectingTileMap/scale-vs-tileZoomLevel logic
        // onZoomComplete() uses — is correct regardless of whether THIS
        // particular rebuild actually reset the live zoom or not, since
        // it's measuring ground truth instead of assuming an outcome.
        // Deliberately CSS-only (font/icon-size vars, no
        // builder.setMarkerScaleFactor()/second refresh cycle here) — a
        // native marker's own width/height only actually changes on the
        // NEXT real zoom or full rebuild that rebuilds its dataSource, a
        // smaller/separate lag this fix doesn't chase.
        const inst = this.mapInstance as any;
        const expectingTileMap = this.mapStyle === "osm" || this.mapStyle === "satellite";
        const liveZoomFactor = expectingTileMap ? inst.tileZoomLevel : inst.scale;
        if (typeof liveZoomFactor === "number") {
          this.updateMarkerLabelScale(liveZoomFactor, expectingTileMap ? this.configuredZoomFactor : 1);
        }
        setTimeout(() => this.animateNavigationLines(), 100);
      }, 200);
    }
  }

  // Confirmed live (per user testing): the marker-render-target group's
  // z-order fix at the bottom of syncLayerDomVisibility() works correctly
  // in "shape" (vector) mode on every trigger, but under a TILE (osm/
  // satellite) base map, right after a Reset/style-switch OR a genuine
  // zoom-in, markers render BEHIND their own layer's lines — until the
  // user clicks or drags anywhere on the map, at which point they correctly
  // snap to the front with no other code change. That points to something
  // tile-mode-specific settling asynchronously a moment after our own
  // direct syncLayerDomVisibility() call already ran (same general class of
  // "Syncfusion's own DOM isn't fully settled yet" issue
  // observeLayerGroupCreation() exists for, evidently not fully covered by
  // it for this specific case) — a genuine user click/drag just happens to
  // land after that settling finishes, which is why it "fixes" it. Rather
  // than chase the exact Syncfusion-internal timing (tile image loading is
  // network-bound and inherently non-deterministic), this re-runs the SAME
  // idempotent correction again a moment later — moving an already-last
  // group to the end again is a harmless no-op, so this only ever helps,
  // never hurts, regardless of whether THIS particular call ends up
  // catching a real late settle or not.
  private zOrderRetryTimer: ReturnType<typeof setTimeout> | undefined;

  private scheduleZOrderRetry(): void {
    clearTimeout(this.zOrderRetryTimer);
    this.zOrderRetryTimer = setTimeout(() => this.syncLayerDomVisibility(), 600);
  }

  // Confirmed against a live render: toggling a Syncfusion layer's own
  // `visible` flag to false updates the data model correctly (checkbox,
  // mapOptions.layers[i].visible) but Syncfusion does NOT actually hide
  // that layer's rendered shape/boundary — not from the [layers] binding
  // alone, and not even after an explicit mapInstance.refresh() call. Only
  // its markers/polygons correctly disappear when a refresh regenerates
  // their DATA (dataSource arrays shrinking to empty) — the shape itself
  // just keeps rendering regardless of `visible`. Since refresh() fully
  // recreates each layer's DOM group, this has to run AFTER refresh(), not
  // before, or the display:none we set gets thrown away with the old
  // elements. Same class of DOM-level workaround as wireResetButton()/
  // animateNavigationLines() above for other Syncfusion gaps.
  private syncLayerDomVisibility(): void {
    if (!this.mapOptions?.layers) {
      return;
    }
    const host = this.elRef.nativeElement;
    // buildLayers() (nx-map-builder.service.ts) can paint layers in a
    // different order than they were declared (see its own comment) — DOM
    // position "_LayerIndex_<i>" always follows PAINT order, but
    // getLayerVisible() is keyed by the ORIGINAL layerIndex. renderOrder[i]
    // translates position i back to that original index — without it, this
    // was toggling visibility on whichever layer happened to render at
    // position i, not the one actually checked/unchecked in the panel.
    const renderOrder = this.builder.getRenderOrder();
    // See NXMapBuilderService.markerRenderTargetIndex's own comment — every
    // marker-bearing layer's markers physically render as DOM children
    // INSIDE this one layer's own "_LayerIndex_<n>" group (Syncfusion's
    // native marker DOM only ever goes to one Syncfusion layer under a
    // raster base map). Confirmed live: blanket display:none-ing that whole
    // group whenever the render-target layer itself gets unchecked also
    // hides every OTHER still-checked layer's markers aggregated onto it
    // (e.g. unchecking MOL made SOGL's own markers vanish too, even though
    // SOGL's own checkbox stayed checked and its data was still correctly
    // being fed in). The per-layer marker dataSource already correctly
    // includes/excludes each source layer's own markers (buildMarkerPoints'
    // `layer.visible` gate) — the display:none workaround was only ever
    // needed because Syncfusion doesn't hide a layer's SHAPE boundary via
    // its `visible` flag/data changes (see this method's own top comment),
    // so for the render-target layer specifically, only its shape/polygon
    // children ("_shapeIndex_" in their id, confirmed against Syncfusion's
    // own polygon-rendering source) get hidden — never the whole group,
    // which would blow away other layers' correctly-computed marker DOM
    // sitting alongside those shapes.
    const markerRenderTargetIndex = this.builder.getMarkerRenderTargetIndex();
    let markerRenderTargetGroup: HTMLElement | null = null;
    this.mapOptions.layers.forEach((_layerSettings, i) => {
      const group = host.querySelector(`[id$="_LayerIndex_${i}"]`) as HTMLElement | null;
      if (group) {
        // builder.refresh() always feeds Syncfusion's OWN layers[i].visible
        // as true (see its comment) — reading it here would show every
        // layer as visible regardless of what the user actually toggled.
        // getLayerVisible() is the real per-layer flag that was never
        // handed to Syncfusion, specifically so its layersCollection never
        // drops/renumbers an entry and desyncs this index-based lookup.
        const originalIndex = renderOrder[i] ?? i;
        const visible = this.builder.getLayerVisible(originalIndex);
        if (originalIndex === markerRenderTargetIndex) {
          const shapeElements = group.querySelectorAll('[id*="_shapeIndex_"]') as NodeListOf<HTMLElement>;
          shapeElements.forEach(el => (el.style.display = visible ? "" : "none"));
          markerRenderTargetGroup = group;
        } else {
          group.style.display = visible ? "" : "none";
        }
      }
    });
    // See NXMapBuilderService.markerRenderTargetIndex's own comment — every
    // marker-bearing layer's markers physically live inside this ONE
    // layer's own DOM group, wherever that group happens to fall in paint
    // order. Confirmed live: a layer with its OWN navigation lines that
    // paints AFTER the marker-target layer (e.g. MOL's own lines, when some
    // other layer — earlier in declared order — won the marker-target slot)
    // draws its lines' <path> elements on top of every marker, making a
    // marker's border (and the marker itself) look faded/half-covered.
    // Moving the marker-target's group to be the LAST child of its parent
    // (a DOM move, not a copy — appendChild on an existing node relocates
    // it) puts it after every other layer's <g> in paint order, so markers
    // always render on top regardless of which layer actually won the slot
    // or how many line-only layers paint after it.
    if (markerRenderTargetGroup) {
      markerRenderTargetGroup.parentElement?.appendChild(markerRenderTargetGroup);
      // A SECOND, narrower z-order bug lives INSIDE the marker-render-
      // target's own group, tile (osm/satellite) base maps only — confirmed
      // live: right after a fresh render there, its own children land as
      // [Polygon_Group, Markers_Group, line_Group, dataLableIndex_Group],
      // i.e. Syncfusion's OWN marker rendering inserts the (single, shared —
      // see NXMapBuilderService.markerRenderTargetIndex's own comment)
      // Markers_Group BEFORE that layer's own line_Group, so a marker on
      // THIS SAME layer draws under its own lines regardless of the
      // cross-layer move just above. This exact quirk is also why a real
      // user click/drag on the map was seen to fix it with no other change:
      // Syncfusion's own interactive-zoom/pan handler (Zoom.prototype.
      // applyTransform in ej2-maps' zoom.js) removes and reinserts a fresh
      // line_Group via insertBefore(..., children[1]) on every pan/click —
      // which, as a side effect, ends up BEFORE Markers_Group — self-
      // correcting the very thing being fixed here, just contingent on the
      // user actually interacting rather than happening automatically.
      // Moving Markers_Group to be the LAST child of ITS OWN parent
      // (confirmed live: same "move an existing node" appendChild, not a
      // copy) replicates that same end state directly, on every call here,
      // with no dependency on user interaction. Doesn't touch
      // Polygon_Group's own position — Markers_Group already draws after
      // it either way, so this only needed to move past line_Group/
      // dataLableIndex_Group. Harmless no-op in shape mode (that mode's own
      // render order never had this problem — see this method's own
      // "shape mode: no issue" test result — the selector below simply
      // finds nothing to move there).
      const markersGroup = markerRenderTargetGroup.querySelector(':scope > [id$="_Markers_Group"]') as HTMLElement | null;
      if (markersGroup) {
        markerRenderTargetGroup.appendChild(markersGroup);
      }
    }
  }

  ngAfterViewInit(): void {
    // Only a fallback for a genuinely async config load (a real HTTP
    // source) — loadMap() is kicked off in ngOnChanges, which fires BEFORE
    // ngAfterViewInit, so for an inline/synchronous config (e.g. the
    // bundled real-parent-config.json import) loadMap()'s own subscribe
    // has already injected the CORRECT config-driven template by the time
    // this runs; calling injectMarkerTooltipTemplate() unconditionally
    // here would silently stomp that back to the default every time,
    // which is exactly what was happening before this guard existed.
    if (!document.getElementById("marker-tooltip-template")) {
      this.injectMarkerTooltipTemplate(DEFAULT_TOOLTIP_TEMPLATE);
    }
    this.injectMarkerLabelTemplate();
    this.wireResetButton();
    this.observeLayerGroupCreation();
    this.observeContainerResize();
    this.setupStickyMarkerTooltip();
    this.setupSparklineDock();
    this.setupWheelZoomGuard();
    // Syncfusion renders the zoom toolbar asynchronously after the
    // component initializes — give it a moment before measuring.
    setTimeout(() => {
      this.alignLayerControl();
    }, 300);
  }

  ngOnDestroy(): void {
    // See loadMap()'s own comment — stops either fetch's `next`/`error`
    // callback from firing after this component (and its <ejs-maps>' own
    // DOM) is gone, confirmed live to otherwise crash deep inside
    // Syncfusion's own async shape-render pipeline.
    this.loadMapSubscription?.unsubscribe();
    this.metricOverlaySubscription?.unsubscribe();
    this.layerGroupObserver?.disconnect();
    this.containerResizeObserver?.disconnect();
    document.removeEventListener("visibilitychange", this.documentVisibilityHandler);
    this.stickyTooltipObserver?.disconnect();
    document.removeEventListener("mousemove", this.stickyPointerMoveHandler, NxMapDemoComponent.POINTER_TRACK_CAPTURE);
    const sparkRoot = this.elRef.nativeElement.querySelector(".nx-map");
    sparkRoot?.removeEventListener("click", this.sparklineDockClickHandler);
    sparkRoot?.removeEventListener("wheel", this.wheelZoomGuardHandler, { capture: true } as EventListenerOptions);
    sparkRoot?.removeEventListener("wheel", this.wheelZoomPostCheckHandler);
    clearTimeout(this.loadSettleResizeTimer);
    clearTimeout(this.resetSettleResizeTimer);
    clearTimeout(this.settleZoomCycleTimer);
    clearTimeout(this.settleZoomCycleHideTimer);
    clearTimeout(this.fullscreenSettleZoomTimer);
    clearTimeout(this.fullscreenRebuildSettleTimer);
    clearTimeout(this.fullscreenAlignFinalTimer);
  }

  private layerGroupObserver: MutationObserver | undefined;
  private containerResizeObserver: ResizeObserver | undefined;
  private stickyTooltipObserver: MutationObserver | undefined;

  // Live cursor position (viewport coordinates), kept up to date by a
  // single cheap document-level mousemove listener — read by
  // stickyTooltipObserver's callback below to judge, AT THE MOMENT
  // Syncfusion removes the tooltip, whether the pointer is still
  // plausibly headed for/over it (see setupStickyMarkerTooltip()'s own
  // comment for why this can't just be "is the pointer already over the
  // tooltip DOM" — by the time that could ever become true, the node is
  // usually already gone).
  private lastPointerX = -1;
  private lastPointerY = -1;
  private stickyPointerMoveHandler = (e: MouseEvent): void => {
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;
  };
  // CAPTURE phase (the trailing `true` on add/removeEventListener below),
  // not the default bubble phase — confirmed live via console logging
  // that onMapTooltipRenderComplete() (used by pullTooltipTowardPointer())
  // otherwise still saw lastPointerX/Y stuck at their initial -1/-1 even
  // while genuinely hovering a marker: Syncfusion's own mousemove listener
  // is attached directly to the map's own element (a DESCENDANT of
  // document), and its handling — synchronously triggering
  // tooltipRenderComplete, which this component's own handler runs
  // straight off — all happens during the event's CAPTURE/AT-TARGET pass,
  // before it ever bubbles up to reach a plain bubble-phase listener on
  // document. Capturing here runs this update FIRST, before the event
  // even reaches the map element, so the fresh position is always ready
  // by the time Syncfusion's own synchronous chain needs it.
  private static readonly POINTER_TRACK_CAPTURE = true;

  // The tooltip's own bounding rect, cached the moment it renders (see
  // onMapTooltipRenderComplete() and its own (tooltipRenderComplete)
  // binding in the template) — has to be captured WHILE the element is
  // still attached; by the time stickyTooltipObserver's callback runs
  // (after Syncfusion has already removed it), getBoundingClientRect()
  // on a detached node returns an all-zero rect.
  private lastTooltipRect: DOMRect | undefined;

  // Reported live: hovering a marker's tooltip — or one of its own tiles,
  // for the trend sparkline (see TOOLTIP_TILE_LAYOUTS' own mtt-spark-wrap)
  // — closes it almost immediately, before the pointer can ever actually
  // reach it; confirmed live a second time even after an initial fix
  // attempt here (see git history/PR discussion), which gated resurrecting
  // the tooltip on "the pointer is already over the tooltip element" —
  // that condition can never become true in time: Syncfusion's own
  // MapsTooltip module (read directly from @syncfusion/ej2-maps'
  // ej2-maps.umd.min.js) removes the tooltip element from the DOM
  // (`Y.remove(...)`, a real removal, not a CSS hide) on essentially the
  // very next mousemove/mouseleave off the marker's own (small) hit area —
  // well before the pointer has had time to travel the gap to the
  // tooltip's own floating position, so "already over it" never gets a
  // chance to fire.
  //
  // Fixed instead by judging proximity, not prior hover state: whenever
  // Syncfusion removes the tooltip, check the CURRENT live pointer
  // position (lastPointerX/Y above) against the tooltip's own cached rect
  // (lastTooltipRect), padded generously (STICKY_TOOLTIP_PAD_PX) to cover
  // the gap between the marker and the floating card. Inside that padded
  // rect -> the user is plainly still trying to reach/use the tooltip,
  // so the exact same DOM node is immediately re-appended right back
  // where Syncfusion just removed it from. Outside it -> a genuine
  // "moved away", left removed. Bails out (never resurrects) if a FRESH
  // tooltip already exists in the DOM — Syncfusion may have already
  // started rendering a new one for a different marker in the same tick,
  // and reinserting the old node then would show two at once.
  private setupStickyMarkerTooltip(): void {
    document.addEventListener("mousemove", this.stickyPointerMoveHandler, NxMapDemoComponent.POINTER_TRACK_CAPTURE);

    this.stickyTooltipObserver = new MutationObserver(mutations => {
      for (const mutation of mutations) {
        mutation.removedNodes.forEach(node => {
          if (!(node instanceof HTMLElement) || !node.classList.contains("EJ2-maps-Tooltip")) {
            return;
          }
          if (document.getElementsByClassName("EJ2-maps-Tooltip").length > 0) {
            return;
          }
          const rect = this.lastTooltipRect;
          if (!rect) {
            return;
          }
          const pad = NxMapDemoComponent.STICKY_TOOLTIP_PAD_PX;
          const withinX = this.lastPointerX >= rect.left - pad && this.lastPointerX <= rect.right + pad;
          const withinY = this.lastPointerY >= rect.top - pad && this.lastPointerY <= rect.bottom + pad;
          if (withinX && withinY) {
            mutation.target.appendChild(node);
          }
        });
      }
    });
    // document.body, not just .nx-map — Syncfusion renders the tooltip
    // into <ejs-maps>'s own "Secondary_Element" child (see this file's own
    // scss comment on [id$="_mapsTooltip"]), but removeTooltip() reads
    // straight from document.getElementsByClassName(), which is what this
    // mirrors here — watching broadly is what makes this resilient to
    // exactly which container Syncfusion happens to nest it under.
    this.stickyTooltipObserver.observe(document.body, { childList: true, subtree: true });
  }

  // How far past the tooltip's own edge counts as "still reaching for it"
  // — needs to comfortably cover the real gap between a marker's own tiny
  // hit area and the floating card Syncfusion positions near it (confirmed
  // live: too small a pad still lets the resurrection race lose on a fast
  // mouse move). Generous on purpose; the downside of too-generous is only
  // that the tooltip lingers slightly past where a user would expect, not
  // that it fails to reopen.
  private static readonly STICKY_TOOLTIP_PAD_PX = 60;

  // (tooltipRenderComplete) — see the template's own binding. Two jobs:
  //
  // 1. Pulls the tooltip most of the way back toward the actual hovered
  //    point — reported live the gap Syncfusion's own positioning leaves
  //    between a marker and its tooltip made reaching the tooltip itself
  //    (to read a tile's own sparkline dock, or just to keep it open —
  //    see setupStickyMarkerTooltip()'s own comment on why crossing that
  //    gap matters at all) "a little tricky". lastPointerX/Y (tracked by
  //    stickyPointerMoveHandler for that same sticky-tooltip fix) is the
  //    real screen position that just triggered this render, so it
  //    doubles as "where the hovered point is" here. TOOLTIP_PULL_RATIO
  //    shrinks the gap rather than eliminating it (translating ALL the
  //    way to the pointer would put the tooltip right under the cursor,
  //    which Syncfusion's own auto-flip positioning specifically avoids
  //    for a reason — it'd sit ON TOP of the marker instead of next to
  //    it) — it keeps the SAME side Syncfusion chose (above/below/left/
  //    right, already picked to stay on-screen near a map edge) and just
  //    closes most of the distance.
  // 2. Caches the (POST-pull) rect setupStickyMarkerTooltip()'s observer
  //    needs, while the element is still attached (see lastTooltipRect's
  //    own comment for why this can't be measured later). Re-measured
  //    once more on the next animation frame in case Syncfusion
  //    repositions it after this initial complete event (confirmed live
  //    this can happen for a marker near the map's own edge, where the
  //    tooltip flips side to stay on-screen) — the pull is reapplied
  //    there too, against whatever the NEW position is.
  private static readonly TOOLTIP_PULL_RATIO = 0.65;

  // args.element (below) is Syncfusion's own INNER content node (the
  // Tooltip widget's own `.element`, confirmed live via DOM inspection to
  // be "..._mapsTooltipparent_template", a plain unstyled child) — the
  // ACTUAL positioned box (position: absolute; left/top, class
  // "EJ2-maps-Tooltip", id "..._mapsTooltip") is that node's OWN parent.
  // Confirmed live: applying the pull transform to args.element directly
  // had no visible effect at all — a transform on an unpositioned child
  // that fills its parent doesn't move the parent's own box. This walks
  // up to that real positioned ancestor first; falls back to the node
  // itself if the structure ever changes and it's already the right one.
  private resolveOuterTooltipEl(el: HTMLElement): HTMLElement {
    return (el.closest(".EJ2-maps-Tooltip") as HTMLElement | null) ?? el;
  }

  private pullTooltipTowardPointer(el: HTMLElement): void {
    if (this.lastPointerX < 0 || this.lastPointerY < 0) {
      return;
    }
    const rect = el.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    const dx = (this.lastPointerX - centerX) * NxMapDemoComponent.TOOLTIP_PULL_RATIO;
    const dy = (this.lastPointerY - centerY) * NxMapDemoComponent.TOOLTIP_PULL_RATIO;
    // Added on top of whatever left/top Syncfusion already set inline
    // (position: absolute) — a transform, not a left/top rewrite, so this
    // never has to know/recompute Syncfusion's own coordinate system.
    el.style.transform = `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)`;
  }

  onMapTooltipRenderComplete(args: { element?: Element }): void {
    const inner = args?.element;
    if (!(inner instanceof HTMLElement)) {
      return;
    }
    const outer = this.resolveOuterTooltipEl(inner);
    this.pullTooltipTowardPointer(outer);
    this.lastTooltipRect = outer.getBoundingClientRect();
    requestAnimationFrame(() => {
      if (document.body.contains(outer)) {
        this.pullTooltipTowardPointer(outer);
        this.lastTooltipRect = outer.getBoundingClientRect();
      }
    });
  }

  // Set only while the "maximize" chart modal (below) is open — a bigger
  // redraw of whichever tile's trend the user last clicked maximize on,
  // rendered as a real Angular overlay (see the template's own
  // .nx-map-spark-modal) rather than more raw-DOM string building, since
  // this one DOES live inside Angular's own change detection (no
  // Syncfusion template lookup involved). `svg` is sanitized once here
  // (bypassSecurityTrustHtml) since it's trusted, self-generated markup
  // (NXMapBuilderService.buildSparklineSvg() — no user-authored HTML ever
  // reaches this), not because it's otherwise unsafe.
  // rawSvg kept alongside the sanitized `svg` (needed only for template
  // rendering) specifically for downloadSparkline() below — bypassSecurityTrustHtml()
  // returns an opaque SafeHtml wrapper Angular will render but this code can
  // never read back out as a string, and building the downloadable image
  // needs the actual markup (to swap `currentColor` for its real resolved
  // color — see downloadSparkline()'s own comment for why).
  maximizedSparkline: { title: string; svg: SafeHtml; rawSvg: string } | null = null;

  openSparklineMaximize(title: string, svgMarkup: string): void {
    if (!svgMarkup) {
      return;
    }
    this.maximizedSparkline = { title, svg: this.sanitizer.bypassSecurityTrustHtml(svgMarkup), rawSvg: svgMarkup };
  }

  closeSparklineMaximize(): void {
    this.maximizedSparkline = null;
  }

  // Download-as-image button on the maximize modal ONLY (not the dock's own
  // small maximize/hover view — reported live that's the one place a user
  // actually wants to keep a copy of the chart). Renders the exact same SVG
  // markup already on screen into a PNG — plus a redrawn copy of the
  // modal's own header bar/title above it (see the headerHeight block
  // below) so a saved image is self-identifying on its own, not downloaded
  // as the raw .svg file, a plain image file a user can drop straight into
  // a report or chat without needing an SVG-capable viewer.
  //
  // `currentColor` (buildSparklineSvg()'s own line/dot stroke — see its
  // comment) only resolves correctly while the SVG is still inline in THIS
  // page, inheriting `color` from nx-map-demo.component.scss's own
  // ".nx-map-spark-modal-body .mtt-spark-svg" rule (#47a1f6). Loaded
  // standalone (as this method does, via an off-DOM Image + data URI) it
  // has no such ancestor to inherit from, and would render every line/dot
  // black instead — swapped for that same literal hex here before encoding
  // so the exported PNG actually matches what the modal shows.
  downloadSparkline(): void {
    const sparkline = this.maximizedSparkline;
    if (!sparkline?.rawSvg) {
      return;
    }
    const svgMarkup = sparkline.rawSvg.replace(/currentColor/g, "#47a1f6");
    const widthMatch = /width="(\d+(?:\.\d+)?)"/.exec(svgMarkup);
    const heightMatch = /height="(\d+(?:\.\d+)?)"/.exec(svgMarkup);
    const width = widthMatch ? Number(widthMatch[1]) : 520;
    const height = heightMatch ? Number(heightMatch[1]) : 220;

    // Reported live: a downloaded chart with no title on it is ambiguous
    // once it's out of context (saved next to a dozen other metrics' PNGs,
    // or pasted into a report) — this reproduces the modal's own header bar
    // (nx-map-demo.component.scss's own ".nx-map-spark-modal-header",
    // #eaf4ff background + the same #ffcb05 accent border) as real canvas
    // drawing ABOVE the chart image, not by drawing the modal's actual DOM
    // (getting THAT into a canvas would mean html2canvas or similar just
    // for one text line — the header has no other content worth capturing).
    const headerHeight = 40;
    const title = `${sparkline.title || "Trend"} — trend`;

    const svgBlob = new Blob([svgMarkup], { type: "image/svg+xml;charset=utf-8" });
    const svgUrl = URL.createObjectURL(svgBlob);
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height + headerHeight;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#eaf4ff";
        ctx.fillRect(0, 0, width, headerHeight);
        ctx.fillStyle = "#ffcb05";
        ctx.fillRect(0, headerHeight - 3, width, 3);
        ctx.fillStyle = "#14213d";
        ctx.font = "bold 14px Arial, sans-serif";
        ctx.textBaseline = "middle";
        ctx.fillText(title, 16, headerHeight / 2 - 1, width - 32);
        // A plain white backdrop under the chart itself — the SVG has no
        // background of its own (see buildSparklineSvg()), so without this
        // the exported PNG would have a transparent one there, reading as
        // broken/cut-out wherever it's later pasted onto anything but a
        // white background.
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, headerHeight, width, height);
        ctx.drawImage(img, 0, headerHeight, width, height);
      }
      URL.revokeObjectURL(svgUrl);
      const link = document.createElement("a");
      link.href = canvas.toDataURL("image/png");
      link.download = `${(sparkline.title || "trend").replace(/[^a-z0-9]+/gi, "-")}.png`;
      link.click();
    };
    img.src = svgUrl;
  }

  // CLICK, not hover — a tile with data-spark-title is a decent-sized
  // target, but the shared dock sits BELOW the whole tile grid, and
  // reaching its own maximize button meant moving the pointer down PAST
  // every other tile first; reported live that crossing switched the
  // dock to whichever tile the pointer happened to pass over on the way,
  // so it was never showing the metric actually being reached for by the
  // time the pointer got there. A click is a single deliberate act on
  // exactly one tile — the pointer's path getting there doesn't matter.
  //
  // One delegated handler (not one per tile/dock/button — all three get
  // rebuilt from scratch on virtually every mousemove tick while the
  // tooltip shows, see setupStickyMarkerTooltip()'s own comment; a
  // listener attached to any one instance would be gone the moment
  // Syncfusion replaces it) straight from .nx-map itself, which persists
  // for this component's whole lifetime — checks the maximize button
  // first (it sits INSIDE a tile-less area of the dock, never inside a
  // .mtt-stat, so there's no ambiguity about which branch a given click
  // belongs to).
  private sparklineDockClickHandler = (e: Event): void => {
    const target = e.target as HTMLElement;
    const maximizeBtn = target?.closest?.(".mtt-spark-maximize") as HTMLElement | null;
    if (maximizeBtn) {
      this.openSparklineMaximize(maximizeBtn.getAttribute("data-title") ?? "", maximizeBtn.getAttribute("data-svg") ?? "");
      return;
    }
    const tile = target?.closest?.(".mtt-stat--has-spark") as HTMLElement | null;
    if (!tile) {
      return;
    }
    const tooltipEl = tile.closest(".marker-tooltip");
    const dock = tooltipEl?.querySelector(".mtt-spark-dock");
    if (!dock) {
      return;
    }
    // Visual "which tile am I looking at" cue — cleared off every tile in
    // THIS tooltip first (there's only ever one active at a time), then
    // set on the one just clicked.
    tooltipEl?.querySelectorAll(".mtt-stat--spark-active").forEach(el => el.classList.remove("mtt-stat--spark-active"));
    tile.classList.add("mtt-stat--spark-active");
    const smallSrc = tile.querySelector(".mtt-spark-src") as HTMLTemplateElement | null;
    const bigSrc = tile.querySelector(".mtt-spark-big-src") as HTMLTemplateElement | null;
    const title = tile.getAttribute("data-spark-title") ?? "";
    const titleEl = dock.querySelector(".mtt-spark-dock-title");
    const bodyEl = dock.querySelector(".mtt-spark-dock-body");
    if (titleEl) {
      titleEl.textContent = title;
    }
    if (bodyEl) {
      bodyEl.innerHTML = smallSrc?.innerHTML ?? "";
    }
    const dockMaximizeBtn = dock.querySelector(".mtt-spark-maximize");
    if (dockMaximizeBtn) {
      // Stashed as attributes on the button itself (via setAttribute, so
      // the browser handles quoting/escaping the raw SVG markup — no
      // manual escaping needed) rather than captured in this closure —
      // Syncfusion rebuilds this whole tooltip's innerHTML on virtually
      // every mousemove tick while it's showing (see
      // setupStickyMarkerTooltip()'s own comment), so the button a LATER
      // click on maximize actually reads from is a fresh node each time;
      // only data living ON that fresh node survives to be read back.
      dockMaximizeBtn.setAttribute("data-title", title);
      dockMaximizeBtn.setAttribute("data-svg", bigSrc?.innerHTML ?? "");
    }
    dock.classList.add("mtt-spark-dock--visible");
  };

  private setupSparklineDock(): void {
    const root = this.elRef.nativeElement.querySelector(".nx-map");
    if (!root) {
      return;
    }
    root.addEventListener("click", this.sparklineDockClickHandler);
  }

  // Syncfusion's toolbar ZoomOut button self-disables once the live zoom
  // reaches zoomSettings.minZoom (see buildZoom()'s own comment — set to 1
  // here), but mouse-wheel zoom has NO equivalent floor check of its own:
  // every wheel tick is forwarded straight into Syncfusion's internal zoom
  // handler with no throttling, so a fast scroll-down burst right at the
  // floor can queue several zoom-out ticks before Syncfusion's own
  // clamp-then-redraw settles between them — confirmed live as the map's
  // own SVG going blank right after a Reset + fast scroll-down, the same
  // class of internal-state race already deferred for double-click-after-
  // Reset (see project_syncfusion_zoom_bug memory), just reachable a
  // different way. This listener is attached in the CAPTURE phase on
  // .nx-map (see setupWheelZoomGuard()'s own comment on why that stable
  // wrapper, not .map-container/<ejs-maps> itself) so it runs BEFORE
  // Syncfusion's own bubble-phase wheel handler.
  //
  // A time-based rate limit on EVERY zoom-out tick was tried here first
  // (swallowing any tick within ~180ms of the last one forwarded, to give
  // Syncfusion's own zoom/render cycle time to settle) but confirmed live
  // to make zoom-out noticeably SLOWER/less responsive than zoom-in even
  // for completely ordinary scrolling far above the floor. Removing it
  // entirely, in turn, confirmed live to make the runaway-past-floor
  // symptom easy to reproduce again — so it WAS doing real work, just
  // applied too broadly. Scoped instead to only the danger zone: the
  // throttle now only applies once the live zoom is already within
  // NEAR_FLOOR_MULTIPLIER x the configured floor (default floor 1 ->
  // throttling only starts at/under scale 3) — ordinary zoom-out from
  // further away is completely unthrottled, and only the actual
  // near-floor range (where a fast burst can realistically overshoot past
  // minZoom before Syncfusion's own zoom/render cycle settles) pays the
  // small per-tick delay. wheelZoomPostCheckHandler below (plus
  // onZoomComplete()'s own correction) still self-heals via
  // resetToConfiguredView() if anything gets through regardless.
  private static readonly NEAR_FLOOR_MULTIPLIER = 3;
  private static readonly WHEEL_ZOOM_OUT_MIN_INTERVAL_MS = 120;
  private lastWheelZoomOutTime = 0;

  private wheelZoomGuardHandler = (event: WheelEvent): void => {
    if (event.deltaY <= 0) {
      return;
    }
    if (this.mapInstance) {
      const inst = this.mapInstance as any;
      const expectingTileMap = this.mapStyle === "osm" || this.mapStyle === "satellite";
      const liveZoomFactor = expectingTileMap ? inst.tileZoomLevel : inst.scale;
      const floor = this.mapOptions?.zoomSettings?.minZoom ?? 1;
      const nearFloor = typeof liveZoomFactor === "number" && liveZoomFactor <= floor * NxMapDemoComponent.NEAR_FLOOR_MULTIPLIER;
      if (nearFloor) {
        const now = performance.now();
        if (now - this.lastWheelZoomOutTime < NxMapDemoComponent.WHEEL_ZOOM_OUT_MIN_INTERVAL_MS) {
          event.preventDefault();
          event.stopImmediatePropagation();
          return;
        }
        this.lastWheelZoomOutTime = now;
      }
      // Confirmed live: onZoomComplete()'s own correction (triggered off
      // Syncfusion's `(zoomComplete)` event) is NOT a reliable place to
      // catch this — once the internal scale has actually collapsed well
      // past the floor (confirmed live down to 0.01, two orders of
      // magnitude past minZoom), Syncfusion doesn't necessarily fire
      // another zoomComplete afterward for us to react to, so that
      // correction can sit waiting for a signal that never arrives. This
      // handler already reads the SAME live inst.scale/tileZoomLevel on
      // every single wheel tick, synchronously, with no dependency on
      // Syncfusion's own event firing — so it can catch corruption
      // (already BELOW the floor, not just at it) and self-heal
      // immediately via the same resetToConfiguredView() full rebuild
      // onZoomComplete()'s correction uses, without waiting on anything
      // Syncfusion controls. Guarded on !settleZoomCycleActive so repeated
      // wheel ticks during the correction's own rebuild don't retrigger it.
      if (typeof liveZoomFactor === "number" && liveZoomFactor <= floor) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (liveZoomFactor < floor && !this.settleZoomCycleActive) {
          this.resetToConfiguredView();
        }
        return;
      }
    }
  };

  // Confirmed live the pre-check above still isn't enough on its own: a
  // single "fast" wheel tick can carry a large enough deltaY that
  // Syncfusion's own zoom-out math computes the runaway scale (down to
  // 0.01, confirmed live) DURING that same event's processing — our
  // pre-check only ever sees the scale as it stood BEFORE this event, so
  // it can't catch damage that happens WITHIN it, and if the user stops
  // scrolling right after that one bad tick there's no NEXT tick left to
  // trigger the pre-check's correction either. This is a SEPARATE
  // listener on the same target, registered WITHOUT capture (bubble
  // phase) — Syncfusion's own wheel-zoom handler is already attached by
  // the time setupWheelZoomGuard() runs (its child <ejs-maps> component's
  // own ngAfterViewInit fires before this parent's, same as every other
  // Syncfusion-instance access in this file assumes), and same-phase
  // listeners on one target fire in registration order — so this runs
  // AFTER Syncfusion has already fully processed the event, letting it
  // see (and self-heal, same resetToConfiguredView() full rebuild) the
  // damage from THIS SAME tick, not just whatever an earlier tick left
  // behind.
  private wheelZoomPostCheckHandler = (): void => {
    if (!this.mapInstance || this.settleZoomCycleActive) {
      return;
    }
    const inst = this.mapInstance as any;
    const expectingTileMap = this.mapStyle === "osm" || this.mapStyle === "satellite";
    const liveZoomFactor = expectingTileMap ? inst.tileZoomLevel : inst.scale;
    const floor = this.mapOptions?.zoomSettings?.minZoom ?? 1;
    if (typeof liveZoomFactor === "number" && liveZoomFactor < floor) {
      this.resetToConfiguredView();
    }
  };

  // Confirmed live: attaching straight to ".map-container" (the <ejs-maps>
  // element itself) silently attached NOTHING — getEventListeners()
  // showed no wheel listener there at all. Same root cause wireResetButton()
  // /setupSparklineDock() already document for their own delegated
  // listeners: the config here loads asynchronously (see ngAfterViewInit's
  // own comment), so <ejs-maps> may not exist yet the moment this runs,
  // and applyBaseMapStyle()'s destroy/recreate cycle (style switch, Reset)
  // can replace it with a brand-new element later regardless — either way
  // a listener bound directly to that specific node is either never
  // attached or silently orphaned. ".nx-map" (the outermost wrapper,
  // unconditionally present in the template, never destroyed/recreated by
  // any rebuild path) is the same stable delegation root those two
  // already rely on. Wheel events over the map bubble up through it
  // regardless of which <ejs-maps> instance is currently live, so both
  // the capture-phase pre-check and the bubble-phase post-check still see
  // every tick — and since ".nx-map" is an ANCESTOR of wherever Syncfusion
  // attaches its own handler, capture-phase ordering (outer listeners
  // fire before inner ones) and bubble-phase ordering (inner listeners
  // fire before outer ones) both hold automatically, with no dependency
  // on registration order the way same-target listeners would need.
  private setupWheelZoomGuard(): void {
    const nxMapRoot = this.elRef.nativeElement.querySelector(".nx-map");
    nxMapRoot?.addEventListener("wheel", this.wheelZoomGuardHandler, { capture: true, passive: false });
    nxMapRoot?.addEventListener("wheel", this.wheelZoomPostCheckHandler, { passive: true });
  }

  // Syncfusion's own resize handling (mapInstance's internal listener, and
  // every plain @HostListener("window:resize") in this file) only ever
  // reacts to the BROWSER's own native resize event — never fired by a
  // purely CSS-driven container resize, e.g. a host application's own
  // sidebar/left-menu collapsing or expanding, which changes .nx-map's own
  // size with no window resize involved at all. Confirmed live: toggling
  // such a menu left the map's own SVG pinned to its LAST real-window-
  // resize pixel size — either overflowing into now less space, or leaving
  // newly available space blank — and only self-corrected on an actual
  // window resize (e.g. maximize/restore) afterwards. A ResizeObserver on
  // .nx-map itself fires on ANY size change regardless of cause.
  //
  // Two things were tried here first and confirmed live NOT to work:
  //   1. Dispatching a SYNTHETIC window `resize` — the event fires (window's
  //      own listeners do run) but the rendered <ejs-maps> SVG's own
  //      width/height attributes stayed exactly the same afterwards.
  //   2. mapInstance.refresh() (Syncfusion's own public API, already used
  //      elsewhere in this file for other cases) — this ALSO left the SVG's
  //      width/height unchanged. Reading ej2-maps' own source explains why:
  //      Maps.prototype.refresh() (inherited from ej2-base's Component)
  //      just calls render() again, and render() re-paints from
  //      this.availableSize AS ALREADY CACHED — it never re-measures the
  //      container. Only mapsOnResize() (ej2-maps/src/maps/maps.js, the
  //      SAME handler Syncfusion's own internal window-resize listener
  //      calls) actually recomputes availableSize (via its own
  //      calculateSize()) and rebuilds the SVG accordingly — confirmed live
  //      this one does resize correctly. It's a public prototype method
  //      (present, unprefixed, in ej2-maps' own maps.d.ts) despite reading
  //      as an internal event handler; MapsComponent extends Maps directly,
  //      so it's reachable straight off the same mapInstance ViewChild
  //      every other Syncfusion call in this file already uses. The Event
  //      argument is required by its signature but unused in its own body.
  // skipFirst avoids an unnecessary call on initial mount — ResizeObserver's
  // callback always fires once immediately with the starting size, which
  // isn't a real resize.
  private observeContainerResize(): void {
    const host = this.elRef.nativeElement.querySelector(".nx-map");
    if (!host || typeof ResizeObserver === "undefined") {
      return;
    }
    let skipFirst = true;
    this.containerResizeObserver = new ResizeObserver(entries => {
      if (skipFirst) {
        skipFirst = false;
        return;
      }
      // 0x0 = the map is hidden (display:none — e.g. the host switched to
      // another in-app tab). Re-rendering now would lay the map out at
      // Syncfusion's 600x450 fallback; wait for it to be shown again, which
      // fires this observer once more with the real size.
      const rect = entries[0]?.contentRect;
      if (!rect?.width || !rect?.height) {
        return;
      }
      this.mapInstance?.mapsOnResize(new Event("resize"));
      if (this.geometrySettlePending) {
        this.scheduleGeometrySettle(WINDOW_RESIZE_SETTLE_DELAY_MS);
      }
    });
    this.containerResizeObserver.observe(host);
    document.addEventListener("visibilitychange", this.documentVisibilityHandler);
  }

  // Reported live (host application): zoom the browser while the map is
  // hidden — another in-app tab, or another browser tab of the same site
  // (browser zoom is per-site) — and the map comes back INVISIBLE until the
  // next zoom. Syncfusion's own window-resize handler ran while the
  // container measured 0x0, cached its 600x450 fallback as availableSize
  // and drew a 1x1 SVG (reproduced: element back to 1428x856, availableSize
  // still 600x450), and nothing re-measured once it was visible again. On
  // return to a visible document, re-run mapsOnResize() ONLY when the cached
  // layout size no longer matches the real one — mapsOnResize() also resets
  // the map's zoom/pan, so an ordinary tab switch must stay a no-op.
  private documentVisibilityHandler = (): void => {
    if (document.visibilityState === "hidden") {
      return;
    }
    const inst = this.mapInstance as any;
    const el = inst?.element as HTMLElement | undefined;
    if (!inst || inst.isDestroyed || !el?.isConnected) {
      return;
    }
    const width = el.clientWidth;
    const height = el.clientHeight;
    const cached = inst.availableSize;
    const stale = !cached || Math.abs(cached.width - width) > MAP_SIZE_TOLERANCE_PX || Math.abs(cached.height - height) > MAP_SIZE_TOLERANCE_PX;
    if (width > 0 && height > 0 && stale) {
      inst.mapsOnResize(new Event("resize"));
      this.scheduleGeometrySettle(WINDOW_RESIZE_SETTLE_DELAY_MS);
    } else if (this.geometrySettlePending) {
      this.scheduleGeometrySettle(0);
    }
  };

  // Reported live (host application, not this demo): in "shape" mode, the
  // map's rendered content sometimes starts scrolled slightly UP inside its
  // own container — its top edge cut off/invisible — until the user drags
  // (pans) the map, after which it snaps to the correct position with no
  // other change. Same root class of issue observeContainerResize() above
  // exists for: Syncfusion measures the container's geometry ONCE at
  // mount to compute its initial layout, and never re-measures on its own
  // afterward — a genuine SIZE change is covered by the ResizeObserver
  // above, but a host page whose surrounding layout is still settling
  // (a sidebar animating in, async content loading above the map, a flex/
  // grid reflow not yet finished) can leave the container's POSITION wrong
  // at that exact measurement instant with no accompanying size change at
  // all, which a ResizeObserver never fires for. A real drag triggers
  // Syncfusion's own interactive pan handling, which DOES re-measure from
  // current geometry — this is why panning "fixes" it.
  //
  // Two corrections were tried here first and confirmed live NOT to fix
  // this (both in the real host integration app — this repo's own demo
  // never reproduces the bug at all, in shape mode or otherwise):
  //   1. mapInstance.mapsOnResize() — recomputes measured container SIZE
  //      (via its own calculateSize()) but not the actual defect, which is
  //      Syncfusion's internal pan/scale TRANSFORM being stale against the
  //      by-then-settled container position.
  //   2. Manually replaying onZoomComplete()'s own refresh()/marker-rebuild
  //      logic — still doesn't touch the transform, for the same reason.
  // What DOES fix it, confirmed live, is a genuine toolbar zoom-in then
  // zoom-out — see triggerSettleZoomCycle()'s own comment for the
  // mechanism and why that specific Syncfusion internal is the missing
  // piece. Only fires for the VERY FIRST `loaded` this component ever
  // sees, not every rebuild — confirmed live this needs restricting: a
  // real zoom action is a visible (if brief) animated transform change,
  // and by the time any later rebuild (Reset/style-switch/circular-chart-
  // click) happens the surrounding host-page layout has long since
  // settled, so running this again there only adds an unnecessary extra
  // zoom flash with no corrective value there. The late-layout-settle
  // problem this exists for is specifically a first-mount concern (a host
  // app's surrounding layout still animating in right as this component
  // first initializes), so restricting it to the first load keeps the fix
  // without the extra flash everywhere else. resetToConfiguredView() below
  // re-runs the same triggerSettleZoomCycle() correction scoped to Reset
  // specifically, since that symptom was also reported live there.
  private hasScheduledInitialLoadSettle = false;
  private loadSettleResizeTimer: ReturnType<typeof setTimeout> | undefined;

  private scheduleLoadSettleResize(): void {
    if (this.hasScheduledInitialLoadSettle) {
      return;
    }
    this.hasScheduledInitialLoadSettle = true;
    clearTimeout(this.loadSettleResizeTimer);
    this.loadSettleResizeTimer = setTimeout(() => {
      this.triggerSettleZoomCycle();
    }, 400);
  }

  private settleZoomCycleTimer: ReturnType<typeof setTimeout> | undefined;

  // The actual fix for the "map content starts scrolled up inside its
  // container, top edge (e.g. Musandam) cut off" symptom — confirmed live
  // to self-correct on a real toolbar zoom-in then zoom-out, even landing
  // back at the exact zoom level it started at. zoomModule.
  // performZoomingByToolBar() (ej2-maps/src/maps/user-interaction/zoom.js
  // — @private-annotated in the .d.ts but a real public property/method on
  // the live instance; the SAME method the toolbar +/- buttons AND the
  // keyboard +/- shortcuts call, per that file's own keyboard handler) is
  // the entry point into Syncfusion's Zoom.prototype.applyTransform(),
  // which is what actually recalculates the pan/scale transform against
  // the container's current geometry — and ONLY ever runs from a real
  // zoom action, which is exactly why mapsOnResize() (recomputes measured
  // SIZE only) and a manual refresh()/marker-rebuild replay (see
  // scheduleLoadSettleResize()'s own comment, both confirmed live NOT to
  // fix this) both miss it. The 'zoomin' call is immediately visible;
  // 'zoomout' is deferred long enough for 'zoomin's own animation
  // (Zoom.prototype.animateTransform() — up to 1000ms by default in shape
  // mode, see that method's own default) to have actually finished before
  // reversing it, so the two don't collide mid-animation.
  //
  // Confirmed live the cycle itself works but is visibly a real zoom
  // animation in and back out — settleZoomCycleActive drives the same
  // nx-map-loading-overlay/spinner metricOverlayLoading already uses (see
  // its own comment), covering the map for the cycle's full duration so
  // the zoom flash never reaches the screen. Stays true past 'zoomout'
  // itself firing, for that call's own animation to finish too, before
  // the overlay lifts.
  private triggerSettleZoomCycle(): void {
    const zoomModule = (this.mapInstance as any)?.zoomModule;
    if (!zoomModule || typeof zoomModule.performZoomingByToolBar !== "function") {
      return;
    }
    this.settleZoomCycleActive = true;
    // See onZoomComplete()'s own comment for why this needs to be
    // suppressed: performZoomingByToolBar() is a REAL Syncfusion zoom
    // action, so it fires the SAME `(zoomComplete)` event a genuine user
    // zoom does — without this guard, this corrective cycle would
    // wrongly mark itself as "a real zoom happened" for
    // hasZoomedSinceFullscreenToggle's own tracking.
    this.suppressZoomTrackingForSettleCycle = true;
    zoomModule.performZoomingByToolBar("zoomin");
    clearTimeout(this.settleZoomCycleTimer);
    this.settleZoomCycleTimer = setTimeout(() => {
      zoomModule.performZoomingByToolBar("zoomout");
      clearTimeout(this.settleZoomCycleHideTimer);
      this.settleZoomCycleHideTimer = setTimeout(() => {
        this.settleZoomCycleActive = false;
        this.suppressZoomTrackingForSettleCycle = false;
      }, 1200);
    }, 1200);
  }

  private settleZoomCycleHideTimer: ReturnType<typeof setTimeout> | undefined;
  private suppressZoomTrackingForSettleCycle = false;

  // Reported live: after a REAL zoom (wheel/double-click/toolbar, not this
  // component's own triggerSettleZoomCycle() correction — see its own
  // comment on why that's suppressed here) happens while fullscreen, a
  // shape-mode map can go entirely invisible on the NEXT maximize/restore
  // — worse than, and NOT fixed by, the plain triggerSettleZoomCycle()
  // correction onFullscreenChange() already runs for every toggle. Root
  // cause (best reconstruction — this repo's own demo never reproduces
  // ANY of this class of bug, so it can't be confirmed by stepping through
  // it live here): a real zoom caches a pan/translate offset anchored to
  // the container's geometry AT THAT MOMENT (Syncfusion's own
  // Zoom.prototype.applyTransform()); fullscreen toggling the container's
  // SIZE afterward leaves that offset anchored to a container that no
  // longer exists, and triggerSettleZoomCycle()'s own zoom-in/zoom-out
  // nudge still computes its own transform relative to that SAME stale,
  // now-nonsensical baseline — it can't recover from it, only a full
  // destroy/recreate (applyBaseMapStyle(), same as Reset) discards it
  // entirely. onFullscreenChange() below only pays that cost (a full
  // rebuild, snapping the view back to the configured center/zoom) when
  // this is true — plain maximize/restore with no zoom in between keeps
  // the lighter, view-preserving triggerSettleZoomCycle() fix that already
  // works for it.
  private hasZoomedSinceFullscreenToggle = false;

  // Syncfusion recreates each layer group's own DOM element asynchronously
  // in reaction to builder.refresh()'s mutated mapOptions.layers array —
  // NOT synchronously within the click handler that triggered it. Confirmed
  // live (MutationObserver timestamps) to land anywhere from ~10ms to
  // ~40ms later, well before the 200ms-debounced "real" Syncfusion
  // mapInstance.refresh() in render() below ever runs. Every freshly
  // recreated element starts visible (see NXMapBuilderService.refresh()'s
  // own comment on why Syncfusion's OWN `visible` flag is always fed as
  // true) — without reacting to this, EVERY currently-hidden layer visibly
  // flashes back on for that whole gap, on every single toggle, not just
  // the one actually clicked (a fixed-delay setTimeout() correction here
  // was tried and confirmed live to be unreliable — the recreation's own
  // timing varies enough that a guessed delay either fires too early, and
  // gets overwritten by the recreation right after, or leaves a visible
  // gap). Reacting to the recreation itself removes the guesswork.
  //
  // Observes `.nx-map` (stable across a base-map style switch's own
  // destroy/recreate of <ejs-maps> — see applyBaseMapStyle()) rather than
  // <ejs-maps> itself, so this one observer, set up once, keeps working
  // across that cycle too. childList only (not attributes) — this only
  // ever needs to react to a layer group ELEMENT appearing, not to
  // syncLayerDomVisibility()'s own `.style.display =` writes, which would
  // otherwise risk a feedback loop.
  private observeLayerGroupCreation(): void {
    const host = this.elRef.nativeElement.querySelector(".nx-map");
    if (!host) {
      return;
    }
    this.layerGroupObserver = new MutationObserver(mutations => {
      const touchesLayerGroup = mutations.some(m =>
        Array.from(m.addedNodes).some(
          n => n instanceof HTMLElement && (n.id.includes("_LayerIndex_") || !!n.querySelector?.('[id*="_LayerIndex_"]'))
        )
      );
      if (touchesLayerGroup) {
        this.syncLayerDomVisibility();
      }
    });
    this.layerGroupObserver.observe(host, { childList: true, subtree: true });
  }

  // Builds this click's effective tooltip layout — the ONLY place any
  // metric id's tile gets decided app-wide, no hardcoded metric-id list
  // involved anywhere in this pipeline. Starts from
  // this.staticTooltipTemplate's own items (if any — a layer's explicit
  // MapConfig.tooltipTemplate pins that metric id's title/position), then
  // adds one auto-generated item for every OTHER component any of
  // `records`' own MetricOverlayRecord.Tooltip.ComponentList entries
  // mention (id via slugifyMetricId(Label), title straight from that same
  // Label) — so a metric id NO config anywhere has ever declared still gets
  // a working tile the very first time the fetched data mentions it,
  // exactly what "tomorrow it might be a different name/different count"
  // needs.
  //
  // `columns` here is the MAP-WIDE default only — a static layer's own
  // MapConfig.tooltipTemplate.columns when set, otherwise
  // DEFAULT_TOOLTIP_TEMPLATE.columns. It does NOT come from any record's
  // own `Tooltip.Columns` — that's a PER-POINT override instead (see
  // MapPoint.tooltipColumns' own comment): applyMetricSelection() forwards
  // it onto just the one point that record matches/creates, never
  // broadcast to every point the way a title/item is.
  private deriveTooltipTemplate(records: MetricOverlayRecord[]): TooltipTemplateConfig {
    const items = new Map<string, TooltipTemplateItem>();
    (this.staticTooltipTemplate?.items ?? []).forEach(item => items.set(item.metricId, item));
    records.forEach(record => {
      (record.Tooltip?.ComponentList ?? []).forEach(component => {
        if (!component.Label) {
          return;
        }
        const metricId = NxMapDemoComponent.slugifyMetricId(component.Label);
        if (!items.has(metricId)) {
          items.set(metricId, { metricId, title: component.Label });
        }
      });
    });
    return {
      columns: this.staticTooltipTemplate?.columns ?? DEFAULT_TOOLTIP_TEMPLATE.columns,
      layout: this.staticTooltipTemplate?.layout,
      items: Array.from(items.values())
    };
  }

  // Shared by loadMap() (initial paint, records: []) and
  // applyMetricSelection() (every circular chart fetch) — derives this click's
  // tooltip layout, re-injects the DOM template, and keeps
  // NXMapBuilderService.tooltipMetricKeys/defaultTooltipColumns/
  // defaultTooltipLayout in the exact same lockstep deriveTooltipTemplate()'s
  // own comment describes, all in one call.
  private applyTooltipTemplate(records: MetricOverlayRecord[]): void {
    const tooltipTemplate = this.deriveTooltipTemplate(records);
    this.injectMarkerTooltipTemplate(tooltipTemplate);
    this.builder.setTooltipMetricKeys(tooltipTemplate.items.map(item => item.metricId));
    this.builder.setDefaultTooltipColumns(tooltipTemplate.columns);
    this.builder.setDefaultTooltipLayout(tooltipTemplate.layout ?? "default");
  }

  // Builds the #marker-tooltip-template element that
  // nx-map-builder.service.ts's markerSettings.tooltipSettings.template
  // looks up by id, via plain DOM APIs rather than declaring it inline in
  // this component's own Angular template — Angular's template compiler
  // parses EVERY element in that template string, even one never meant to
  // be rendered by Angular itself, and chokes on the bare ${...}
  // placeholders Syncfusion's OWN templating engine needs there (NG5002
  // "Invalid ICU message" — Angular reads a lone `{`/`}` as ICU/
  // interpolation syntax, confirmed live). Building it here as a plain
  // string sidesteps Angular's parser entirely; Syncfusion only ever reads
  // this element's innerHTML as text on hover, so how it got into the DOM
  // doesn't matter to it. Appended to document.body (not this component's
  // own element) since Syncfusion's template lookup is a plain
  // document.querySelector(selector) — global scope either way, and this
  // element is never meant to be visible or positioned relative to
  // anything.
  //
  // ${name} is the marker's own name (bound from toMarker()'s dataSource
  // object); ${swatchShape}/${swatchColor}/${swatchImageUrl}, same source,
  // drive the small shape+color swatch ahead of the title (see
  // NXMapBuilderService.toMarker()'s own comment) — the exact same
  // shape/color/imageUrl the real on-map marker itself renders with, so
  // hovering a marker visually confirms "this is the one that looks like
  // that". --swatch-image's own url(${swatchImageUrl}) is deliberately
  // UNQUOTED — confirmed live that Syncfusion's own ${field} substitution
  // mangles a value sitting inside single quotes (url('${swatchImageUrl}')
  // rendered with everything past `url(` silently dropped, corrupting the
  // whole style attribute — the browser was then left parsing the raw
  // slash-separated path text as bogus unquoted HTML attributes). The path
  // itself (e.g. "assets/nx-map/icons/tank.svg") has no characters CSS's
  // own unquoted url() needs quoting for, so dropping the quotes sidesteps
  // it entirely — don't reintroduce them here without re-confirming this
  // is still an issue. toMarker() in nx-map-builder.service.ts precomputes
  // v_/u_/c_/v2_/u2_/d2_/v3_/u3_/d3_<key> fields for each of
  // NXMapBuilderService's own tooltipMetricKeys, since Syncfusion's
  // ${field} template substitution has no loop construct of its own.
  // `config` (deriveTooltipTemplate()'s own output, or
  // NXMapBuilderService.DEFAULT_TOOLTIP_TEMPLATE for the very first
  // pre-load fallback) decides which metrics appear, in what order, under
  // what title, how many tiles per row, and which TOOLTIP_TILE_LAYOUTS
  // entry renders each one — rebuilding this element's innerHTML is
  // enough to change the tooltip's whole layout, no other code path
  // involved. Called again every time loadMap() resolves a fresh
  // baseConfig (rebuildMap(), style switches, Reset...) AND on every circular chart
  // fetch (applyTooltipTemplate() above) — cheap (a handful of string
  // concatenation) and keeps the template in sync with whatever metric
  // ids are actually live right now.
  private injectMarkerTooltipTemplate(config: TooltipTemplateConfig): void {
    let container = document.getElementById("marker-tooltip-template");
    if (!container) {
      container = document.createElement("div");
      container.id = "marker-tooltip-template";
      container.style.display = "none";
      document.body.appendChild(container);
    }

    // Which HTML shape each tile renders as — see TOOLTIP_TILE_LAYOUTS' own
    // comment for how a different deployment plugs in an alternate one.
    const renderTile = TOOLTIP_TILE_LAYOUTS[config.layout ?? "default"] ?? TOOLTIP_TILE_LAYOUTS["default"];
    const tiles = config.items.map(renderTile).join("");
    // No circular chart metric selected (or a static-only point with nothing to
    // show) -> zero tiles for EVERY marker, since `tiles` is built once
    // here from the map-wide derived template, not per-marker. Omitting
    // .mtt-grid entirely (rather than rendering it empty) drops both its
    // margin-top gap and the outer card's min-width, below, so a
    // name-only tooltip sizes to the name instead of the metrics-card
    // dimensions.
    // One shared trend-chart dock per tooltip, AFTER every tile (not one
    // embedded strip per tile — reported live as too small/cramped to
    // actually read). Hidden until setupSparklineDock()'s delegated CLICK
    // handler (not hover — reported live that reaching the dock's own
    // maximize button meant crossing over other tiles first, which kept
    // switching it to whichever tile the pointer passed over on the way)
    // populates + reveals it from whichever tile was actually clicked
    // (its own hidden .mtt-spark-src/.mtt-spark-big-src — see
    // TOOLTIP_TILE_LAYOUTS' own comment); stays showing that metric until
    // a DIFFERENT tile is clicked, so moving the pointer down into the
    // dock itself (to read it, or click maximize) never loses it. Omitted
    // for a tile-less (name-only) tooltip, same as .mtt-grid above —
    // nothing to ever populate it with.
    const dock = tiles
      ? `
      <div class="mtt-spark-dock">
        <div class="mtt-spark-dock-header">
          <span class="mtt-spark-dock-title"></span>
          <button type="button" class="mtt-spark-maximize" title="Maximize trend">⤢</button>
        </div>
        <div class="mtt-spark-dock-body"></div>
      </div>`
      : "";
    const grid = tiles
      ? `<div class="mtt-grid" style="grid-template-columns: repeat(\${columns}, 1fr);">${tiles}</div>${dock}`
      : "";

    // A single CSS grid, not pre-split into fixed `columns`-many-wide rows
    // at build time — `grid-template-columns` itself comes from
    // `${columns}`, a per-MARKER Syncfusion field (NXMapBuilderService.
    // toMarker(): point.tooltipColumns ?? the map-wide default), not a
    // fixed value baked into this shared template. That's what makes
    // MapPoint.tooltipColumns a genuinely PER-POINT override — every
    // marker substitutes its OWN column count into the exact same
    // template HTML, wrapping tiles into that many columns automatically
    // (the browser's grid layout, not row-slicing here).
    //
    // `${layoutClass}` on the outer element is the same per-marker trick
    // for MapPoint.tooltipLayout — a CSS class name (e.g.
    // "mtt-layout-compact") scoping alternate tile styling rules (see
    // nx-map-demo.component.scss) onto just THIS marker's tooltip
    // instance, still built from this exact same shared markup.
    container.innerHTML = `
      <div class="marker-tooltip \${layoutClass}${tiles ? "" : " mtt-name-only"}\${tooltipEmptyClass}">
        <div class="mtt-header">
          <span class="mtt-swatch mtt-swatch--\${swatchShape}" style="--swatch-color: \${swatchColor}; --swatch-image: url(\${swatchImageUrl});"></span>
          <span class="mtt-title">\${name}</span>
        </div>
        ${grid}
      </div>
    `;
  }

  // Builds the #marker-label-template element that
  // nx-map-builder.service.ts's buildMarkerPoints() looks up (via
  // markerSettings.template) for the overlay layer it adds when a group's
  // activeMetricId is set — an always-visible icon + metric value/color
  // label per point, as opposed to #marker-tooltip-template above
  // (hover-only, always visible with the base layer). Same
  // plain-DOM-string-building approach and same reasoning for it (Angular's
  // template compiler chokes on bare ${...} placeholders — see
  // injectMarkerTooltipTemplate()'s own comment).
  //
  // ${color}, ${textColor}, ${label}, ${iconShape}, and ${iconSize} come
  // straight from toMetricOverlayMarker()'s own dataSource object in
  // nx-map-builder.service.ts — `label` is already "name<br>value" for the
  // active metric, `color` is that reading's resolved icon color (see that
  // method's own comment for the full reading.color/NON_COMPLIANT_COLOR/
  // point.color priority order), `textColor` is the SAME resolution but for
  // the label text specifically (falls back to `color` when the reading
  // doesn't set its own textColor, so icon and text stay in sync unless a
  // reading deliberately splits them), `iconShape` is "diamond"/"triangle"/
  // "circle" selecting which .marker-label-icon--* CSS rule draws the icon
  // — set once here as a CSS custom property (\`--icon-color\`) rather than
  // a shape-specific inline style property, since different shapes need
  // different CSS properties to carry the same color (border-bottom-color
  // for a triangle, background for a diamond/circle) — and `iconSize` is
  // that SAME point's own configured marker width (mol.json/group/theme,
  // see toMetricOverlayMarker()'s own comment), set as a PER-MARKER
  // \`--icon-size\` custom property so each overlay icon renders at the
  // exact size that point was actually configured with, instead of every
  // marker sharing one global size regardless of its own config.
  private injectMarkerLabelTemplate(): void {
    if (document.getElementById("marker-label-template")) {
      return;
    }
    const container = document.createElement("div");
    container.id = "marker-label-template";
    container.style.display = "none";
    container.innerHTML = `
      <div class="marker-label">
        <span class="marker-label-icon marker-label-icon--\${iconShape}" style="--icon-color: \${color}; --icon-size: \${iconSize}px;"></span>
        <span class="marker-label-text" style="color: \${textColor};">\${label}</span>
      </div>
    `;
    document.body.appendChild(container);
  }

  // Neither a mol (native Syncfusion) marker's own width/height NOR the
  // metric-overlay template's icon/label are SVG elements inside the map's
  // own zoomed/scaled <g> — a native marker is re-rendered fresh at its
  // dataSource's own fixed pixel width/height on every zoom (Syncfusion
  // doesn't grow it on its own), and .marker-label-text/.marker-label-icon
  // are plain HTML overlay divs, same story (confirmed live: both stayed
  // pinned at their original size regardless of zoom level before this
  // existed). This single method drives BOTH: it writes CSS custom
  // properties onto the document root — the same ::ng-deep-global scope
  // .marker-label-text/.marker-label-icon--* themselves already live in
  // (see their own comments on why Syncfusion renders these outside this
  // component's normal encapsulation) — AND returns a plain multiplier for
  // NXMapBuilderService.setMarkerScaleFactor() to apply to every mol
  // marker's own width/height in toMarker() on the SAME rebuild
  // (onZoomComplete() calls builder.refresh() right after, so the freshly
  // scaled dataSource actually reaches Syncfusion this cycle, not next).
  //
  // Anchored to a caller-supplied `baselineZoom` — both the label and every
  // marker start at their ordinary configured size right at that baseline,
  // and only grow past that as the user zooms in further. Deliberately a
  // PARAMETER rather than reading this.configuredZoomFactor directly here —
  // that field is only a real geographic zoom LEVEL (e.g. 5) for a TILE
  // (osm/satellite) main layer; a "shape" (vector) base map's own live zoom
  // comes from inst.scale instead (see onZoomComplete()'s own comment on
  // why zoomSettings.zoomFactor itself is stale), which is a totally
  // different unit starting at 1 with no relation to configuredZoomFactor's
  // tile levels at all — confirmed live comparing inst.scale (maxed at ~4
  // after three toolbar zoom-ins) against a configuredZoomFactor of 5 left
  // growth permanently clamped to 0 in shape mode. onZoomComplete() picks
  // the right baseline (this.configuredZoomFactor for a tile map, 1 —
  // vector maps' own untouched starting scale — otherwise) to match
  // whichever live value (tileZoomLevel vs scale) it's passing in as
  // `zoomFactor`.
  //
  // All the growth-rate/cap constants below are just a starting tuning —
  // adjust freely, this is purely cosmetic. Never below the base size in
  // either case (Math.max(0, …)) — zooming OUT past the baseline keeps
  // everything at its normal size rather than shrinking it, since only
  // growth was asked for here.
  private static readonly MARKER_LABEL_BASE_FONT_PX = 10;
  private static readonly MARKER_LABEL_MAX_FONT_PX = 22;
  private static readonly MARKER_LABEL_PX_PER_ZOOM_LEVEL = 1.6;
  private static readonly MARKER_ICON_BASE_PX = 12;
  private static readonly MARKER_SCALE_PER_ZOOM_LEVEL = 0.15;
  private static readonly MARKER_SCALE_MAX = 2.2;

  private updateMarkerLabelScale(zoomFactor: number, baselineZoom: number): number {
    const grownFont =
      NxMapDemoComponent.MARKER_LABEL_BASE_FONT_PX + Math.max(0, zoomFactor - baselineZoom) * NxMapDemoComponent.MARKER_LABEL_PX_PER_ZOOM_LEVEL;
    const fontSize = Math.min(NxMapDemoComponent.MARKER_LABEL_MAX_FONT_PX, grownFont);
    document.documentElement.style.setProperty("--marker-label-font-size", `${fontSize}px`);

    const scaleFactor = Math.min(
      NxMapDemoComponent.MARKER_SCALE_MAX,
      1 + Math.max(0, zoomFactor - baselineZoom) * NxMapDemoComponent.MARKER_SCALE_PER_ZOOM_LEVEL
    );
    document.documentElement.style.setProperty("--marker-icon-size", `${NxMapDemoComponent.MARKER_ICON_BASE_PX * scaleFactor}px`);
    return scaleFactor;
  }

  // Syncfusion's own `resize` event fires once ITS internal resize handling
  // (redrawing the SVG) has started, but NOT necessarily once the zoom
  // toolbar has finished being repositioned within that redraw — a flat
  // 50ms delay here used to just guess it was done by then. Reported live:
  // during an actual window drag-resize, the layer button consistently
  // ended up pinned to the far left (a stale/mid-move toolbarRect fed into
  // alignLayerControl()'s right-edge math) and only self-corrected on the
  // NEXT thing that happened to call alignLayerControl() again — e.g.
  // toggleLayerPanel()'s own re-measure on open — never on the resize
  // itself. Root cause: nothing guaranteed Syncfusion's toolbar element had
  // actually stopped moving by the time we measured it.
  //
  // Confirmed live (dispatching a synthetic resize against a resized
  // container) that the toolbar can still be mid-move well past a short
  // poll window — an earlier version of this fix that gave up after ~8
  // quick attempts (~320ms) locked in a stale position exactly like the
  // original bug, just less often. Fixed with a longer, more forgiving
  // poll (up to ~1.2s across 15 attempts, each a real animation frame
  // apart) PLUS a guaranteed trailing re-measure ~700ms after the last
  // resize event regardless of what the poll concluded — belt-and-suspenders,
  // since no fixed poll count can be proven sufficient against a redraw
  // whose exact timing isn't documented.
  private resizeAlignAttempt = 0;
  private resizeFinalCheckTimer: ReturnType<typeof setTimeout> | undefined;

  // `args` is Syncfusion's own resize event (IResizeEventArgs) — fired from
  // mapsOnResize() BEFORE its delayed re-render, and cancellable.
  //
  // Reported live (host application): switching away from the map's tab and
  // back left the map broken, with Syncfusion throwing
  // "Cannot read properties of null (reading 'querySelectorAll')" inside
  // Marker.markerRender. A host tab can DETACH its inactive content (not
  // just hide it); a window resize while detached (e.g. a browser zoom)
  // still reaches Syncfusion's own window-resize listener, whose 500ms
  // re-render then looks its elements up by id in a document they're no
  // longer in. So: whenever the map isn't actually on screen (detached,
  // 0x0, or a background browser tab), cancel that re-render and mark a
  // geometry settle as pending — observeContainerResize() /
  // documentVisibilityHandler run the real mapsOnResize() plus the
  // stale-transform correction once the map is visible again.
  onMapResize(args?: { cancel?: boolean }): void {
    if (args && !this.isMapVisible()) {
      args.cancel = true;
      this.geometrySettlePending = true;
      return;
    }
    this.resizeAlignAttempt = 0;
    this.scheduleAlignLayerControl();

    clearTimeout(this.resizeFinalCheckTimer);
    this.resizeFinalCheckTimer = setTimeout(() => {
      this.alignLayerControl();
    }, 700);
  }

  private scheduleAlignLayerControl(): void {
    setTimeout(() => {
      const before = this.measureToolbarLeft();
      requestAnimationFrame(() => {
        const after = this.measureToolbarLeft();
        this.resizeAlignAttempt++;
        const stillMoving = before !== null && after !== null && before !== after;
        if (stillMoving && this.resizeAlignAttempt < 15) {
          this.scheduleAlignLayerControl();
          return;
        }
        this.alignLayerControl();
      });
    }, 60);
  }

  // Shared by scheduleAlignLayerControl()'s own stability check and
  // alignLayerControl() could use this too, but stays independent — this
  // one intentionally does the bare minimum (no container lookup, no
  // layerBtnRight math) so polling it repeatedly during a resize stays
  // cheap.
  private measureToolbarLeft(): number | null {
    const toolbar = this.elRef.nativeElement.querySelector('[id*="Zooming_ToolBar"]') as Element | null;
    return toolbar ? toolbar.getBoundingClientRect().left : null;
  }

  // Fires once Syncfusion's initial render (shapes, markers, navigation
  // lines) has actually completed — the reliable point to run the one-time
  // "draw" animation on navigation lines. Reset button wiring is delegated
  // from the host element once in ngAfterViewInit() (see wireResetButton()'s
  // own comment) and survives every rebuild, so it doesn't need re-running
  // here.
  onMapLoaded(): void {
    // Applies the real per-layer visible flags (MapConfig.selected: false,
    // or a runtime toggle mid-rebuild) via the same display:none DOM patch
    // a runtime toggle already uses — see buildLayers()'s own comment for
    // why Syncfusion is never fed a real `visible: false` directly, at
    // build time or refresh time, and why this DOM-level correction is
    // what actually hides a layer instead. `(loaded)` also fires after
    // every REBUILD (a style switch, Reset, a full reload), not just the
    // very first one — calling this unconditionally here (rather than only
    // from render(), which no-ops before mapInstance exists) is what makes
    // a layer that starts unchecked actually start hidden on first paint,
    // not just once a later toggle happens to run syncLayerDomVisibility()
    // for unrelated reasons.
    this.syncLayerDomVisibility();
    this.scheduleZOrderRetry();
    this.animateNavigationLines();
    this.scheduleLoadSettleResize();
    this.loadMetricOnStartIfConfigured();
    // See suppressZoomCenterOverride's own comment. NOT cleared immediately
    // here — confirmed live that a late zoomComplete can still fire (and
    // onZoomComplete()'s own 250ms settle delay adds more room for one)
    // after `loaded` but before Syncfusion's own center-position transition
    // has actually finished landing on the fresh configured center — a
    // reset left zoom LEVEL correctly at the configured value but center
    // stuck on the pre-reset off-center position, meaning the guard had
    // already cleared and let that late zoomComplete's override slip
    // through and lock in the still-transitioning (old) center. A trailing
    // delay past `loaded`, comfortably longer than onZoomComplete()'s own
    // 250ms settle window, is the difference this time.
    clearTimeout(this.suppressZoomCenterOverrideTimer);
    this.suppressZoomCenterOverrideTimer = setTimeout(() => {
      this.suppressZoomCenterOverride = false;
    }, 800);
  }

  private zoomRefreshTimer: ReturnType<typeof setTimeout> | undefined;

  // Verified against a live render (not just theorized): after a real zoom
  // (double-click, wheel, or the toolbar), Syncfusion drops the marker DOM
  // elements for every marker-bearing layer except one — e.g. the base
  // layer's 13 markers vanish entirely while alwusta's 3 remain — even
  // though mapOptions/markerSettings never changed. Calling the Maps
  // component's OWN refresh() (no mapOptions/builder involvement) restores
  // them without resetting the current zoom scale, so this is Syncfusion's
  // own internal render/model desync after a zoom transform, not a data
  // problem on our side.
  //
  // zoomComplete can fire once per wheel tick during continuous scrolling —
  // an earlier version of this handler called refresh() on every tick via
  // the shared render() helper (an un-cancelled setTimeout chain), which
  // stacked up overlapping refreshes during continuous zooming and made the
  // map go blank after enough steps. Clearing the previous timer before
  // scheduling a new one — so only ONE refresh ever fires, after zooming
  // has actually settled — is what's different this time.
  //
  // Open bug: after zooming toward some point other than the map's
  // configured center, the view snaps back to that original center once
  // zooming settles (zoom LEVEL stays correct, only the pan target is
  // lost) — reported on "Map"/"Satellite" (tile) base-map types.
  //
  // A first attempt at fixing this here — capturing mapInstance.centerPosition
  // before refresh() and re-applying it via zoomByPosition() afterward —
  // made things WORSE (confirmed live: it broke "shape" base-map zooming
  // too, previously unaffected) and was reverted. Root cause: centerPosition
  // reads back correctly when a zoom was itself DRIVEN by zoomByPosition()
  // (confirmed live), but apparently does NOT reflect the map's actual
  // pan/center after a real interactive wheel/toolbar zoom — so capturing
  // and reapplying it was forcing the view back to a stale (effectively
  // default) center on every zoom, for every base-map type.
  //
  // This second attempt is narrower, specifically to avoid repeating that
  // exact regression: it only runs for TILE maps (isTileMap — "shape" mode
  // is never touched by this branch at all, structurally, not just by
  // condition), and instead of trusting centerPosition, it derives the
  // live center from the map's own getTileGeoLocation() (a public
  // Syncfusion API converting a pixel coordinate back to lat/long) at the
  // CENTER of the currently-visible map area (mapAreaRect) — reasoning
  // being that whatever pixel-space state a real wheel zoom DOES update
  // (translatePoint/tileTranslatePoint, confirmed live those change during
  // interaction) should still be reflected there, unlike centerPosition.
  //
  // UNVERIFIED — could not confirm this live: two different well-formed
  // synthetic WheelEvent dispatches (including setting the legacy
  // wheelDelta property Syncfusion's handler reads) produced no zoom
  // change at all against the running instance, so the actual interactive
  // zoom code path couldn't be exercised through this automation
  // environment. Needs real-browser confirmation; revert this block back
  // to the plain refresh()-only version above if it makes things worse
  // again, same as last time.
  onZoomComplete(): void {
    // See hasZoomedSinceFullscreenToggle's own comment — every real zoom
    // fires this (`(zoomComplete)`, template-bound), but so does
    // triggerSettleZoomCycle()'s own corrective zoom-in/zoom-out, which
    // must NOT count as "a real zoom happened" here.
    if (!this.suppressZoomTrackingForSettleCycle) {
      this.hasZoomedSinceFullscreenToggle = true;
    }
    clearTimeout(this.zoomRefreshTimer);
    this.zoomRefreshTimer = setTimeout(() => {
      if (this.mapInstance) {
        const inst = this.mapInstance as any;
        // See suppressZoomCenterOverride's own comment — skipped entirely
        // (not just the derivation, the whole override) while a style
        // switch/Reset's destroy-recreate cycle is in flight, so this
        // fix doesn't fight over the view with that correct rebuild.
        //
        // Deliberately NOT `inst.isTileMap` (Syncfusion's own instance
        // flag) — confirmed live that it reads false on the very FIRST
        // zoomComplete after any rebuild even for a genuine tile
        // (osm/satellite) main layer, which was silently skipping the
        // zoomByPosition() correction below on exactly the one event
        // that most needed it (the plausibility check further down
        // already runs unconditionally and computes the right corrected
        // value regardless, but it never got applied to the camera
        // without this). this.mapStyle is our own tracked config, always
        // correct regardless of Syncfusion's own internal readiness.
        const expectingTileMap = this.mapStyle === "osm" || this.mapStyle === "satellite";
        const isTileMap = !this.suppressZoomCenterOverride && expectingTileMap;
        let liveCenter: { latitude: number; longitude: number } | null = null;
        // inst.zoomSettings.zoomFactor is NOT live — confirmed live it stays
        // pinned at whatever this.baseConfig.zoomFactor was configured with,
        // even after real toolbar/wheel zooming genuinely changes the view
        // (inst.scale went 1 -> 7 across three toolbar zoom-ins with
        // zoomSettings.zoomFactor never moving off 1). Syncfusion's OWN
        // toolbar handler (Zoom.prototype.performToolBarAction in
        // ej2-maps' zoom.js) reads the real live level as
        // `isTileMap ? tileZoomLevel : scale` instead — same expectingTileMap
        // flag as above (not inst.isTileMap, same staleness reason).
        const liveZoomFactor = expectingTileMap ? inst.tileZoomLevel : inst.scale;

        if (isTileMap && typeof inst.getTileGeoLocation === "function" && inst.mapAreaRect) {
          const centerX = inst.mapAreaRect.x + inst.mapAreaRect.width / 2;
          const centerY = inst.mapAreaRect.y + inst.mapAreaRect.height / 2;
          const geo = inst.getTileGeoLocation(centerX, centerY);
          if (geo && geo.latitude != null && geo.longitude != null) {
            liveCenter = { latitude: geo.latitude, longitude: geo.longitude };
          }
        }

        // Trust Syncfusion's own live reading directly. A prior anchor/
        // reject mechanism here (rejecting readings >2 levels from a
        // last-known-good anchor) was built to paper over a confirmed
        // Syncfusion-internal crash (null-reference inside their own
        // toolBarZooming/performZoomingByToolBar on the first double-click
        // after Reset) but ended up rejecting legitimate fast scroll-zoom
        // gestures instead — right after a rebuild, the anchor is seeded
        // to the configured zoom/center, so any real multi-level scroll is
        // "implausible" by construction, causing snap-backs and, once
        // corrected, sometimes landing at a stale/wrong center. Removed;
        // the original double-click-after-Reset glitch is deferred to a
        // future Syncfusion/Angular upgrade per prior decision (see
        // project_syncfusion_zoom_bug memory).
        const effectiveZoomFactor = liveZoomFactor;
        const effectiveCenter = liveCenter;

        // A SEPARATE Syncfusion-internal defect from the one above (no
        // exception this time — confirmed live via console: a fast
        // scroll-down burst, even starting from a single zoom-in step
        // above the floor, left inst.scale at 0.01, two full orders of
        // magnitude past zoomSettings.minZoom — Syncfusion applies each
        // wheel tick's zoom-out multiplicatively with NO floor clamp of
        // its own during the gesture; minZoom is only ever consulted by
        // the toolbar button's own enable/disable check, never by the
        // wheel handler's actual scale math, so a fast-enough burst can
        // drive the live scale arbitrarily far past the configured floor
        // before this handler (debounced via zoomRefreshTimer above) ever
        // gets a chance to see it. Confirmed live NOT just scale: the
        // resulting view was the whole map content shrunk into the
        // container's top-left corner, not centered — so Syncfusion's
        // internal pan/translate & zoom-anchor state is ALSO corrupted by
        // the same runaway burst, not just the scale number. Patching
        // inst.scale back to the floor and running triggerSettleZoomCycle()
        // (a lightweight real zoom-in/out) was tried first, but that cycle
        // recomputes its transform relative to the EXISTING (still
        // corrupted) translate/anchor state, so it didn't fix the
        // off-center result. resetToConfiguredView() — the same full
        // destroy/recreate + settle-cycle the Reset button already uses —
        // rebuilds the map fresh at the configured center/zoom instead of
        // patching one property, avoiding needing to know which internal
        // fields got corrupted. Guarded on !settleZoomCycleActive so this
        // can't recurse into itself via the rebuild's own corrective
        // settle cycle.
        const zoomFloor = this.mapOptions?.zoomSettings?.minZoom ?? 1;
        if (typeof effectiveZoomFactor === "number" && effectiveZoomFactor < zoomFloor && !this.settleZoomCycleActive) {
          this.resetToConfiguredView();
          return;
        }

        // Feeds this zoom's real level into MapGroup.minZoomLevel/
        // MapPoint.minZoomLevel's own threshold check
        // (NXMapBuilderService.buildMarkerPoints()) — builder.refresh()
        // regenerates mapOptions.layers[i].markerSettings from the
        // builder's own state (same pattern every other runtime toggle in
        // this component already uses — toggleGroup/toggleLayer/etc.),
        // which is what actually adds/drops a marker across a threshold;
        // the mapInstance.refresh() right after just repaints from that
        // freshly rebuilt mapOptions, same as it always did for the
        // marker-vanishing-after-zoom bug this handler already exists for.
        if (typeof effectiveZoomFactor === "number" && this.mapOptions) {
          this.builder.setZoomLevel(effectiveZoomFactor);
          // Must run BEFORE refresh() below — it computes this zoom's
          // marker scale factor (also used for the CSS-driven label/icon
          // sizing) and feeds it to the builder so the very next refresh()
          // (which rebuilds mapOptions.layers via buildMarkerPoints()) picks
          // up the freshly scaled width/height, not next cycle's.
          const scaleFactor = this.updateMarkerLabelScale(effectiveZoomFactor, expectingTileMap ? this.configuredZoomFactor : 1);
          this.builder.setMarkerScaleFactor(scaleFactor);
          this.builder.refresh(this.mapOptions);
        }

        this.mapInstance.refresh();
        this.syncLayerDomVisibility();
        this.scheduleZOrderRetry();
        this.animateNavigationLines();
        // refresh() regenerates Syncfusion's own toolbar SVG (Reset button
        // included), which used to silently orphan a listener attached
        // directly to that button — wireResetButton() now delegates from
        // the host element instead (see its own comment), so no re-wiring
        // is needed here regardless of how many times the toolbar DOM gets
        // replaced.

        if (isTileMap && effectiveCenter && typeof effectiveZoomFactor === "number" && typeof inst.zoomByPosition === "function") {
          inst.zoomByPosition(effectiveCenter, effectiveZoomFactor);
        }
      }
    }, 250);
  }

  // zoomSettings.resetToInitial governs whether Syncfusion's own toolbar
  // Reset button is active at all, but what it restores to is Syncfusion's
  // own notion of "initial" — UNVERIFIED in this Syncfusion version against
  // our configured mapCenter/zoomFactor (e.g. an OSM main layer's initial
  // view), and per your testing it does NOT match. Wiring our own click
  // listener onto the same button guarantees Reset always lands on exactly
  // what buildZoom()/buildMap() configured, regardless of what Syncfusion's
  // internal Reset does on its own — this runs a moment AFTER Syncfusion's
  // own reset handler, as a correction, not a replacement.
  //
  // Delegated from the component's own host element — which Syncfusion
  // never destroys — rather than attached directly to the Reset button
  // itself. refresh() (every zoomComplete, see onZoomComplete()) and the
  // full destroy/recreate in applyBaseMapStyle() both regenerate the
  // toolbar's SVG DOM wholesale; a listener attached to the OLD button
  // node is silently orphaned by either, which is why Reset used to stop
  // running our correction after the first zoom of a session and fall
  // through to Syncfusion's own uncorrected "reset to initial" (scale 1,
  // wrong center). Delegation means the listener never needs re-attaching
  // no matter how many times the button underneath gets replaced — this
  // only needs to run once, in ngAfterViewInit().
  private wireResetButton(): void {
    const host = this.elRef.nativeElement;
    host.addEventListener("click", (event: Event) => {
      const target = event.target as Element | null;
      const matched = !!target?.closest('[id*="_Reset"], [title="Reset"]');
      if (matched) {
        setTimeout(() => this.resetToConfiguredView(), 50);
      }
    });
  }

  // Re-applies the CURRENT base-map style via applyBaseMapStyle() — same
  // centerPosition (mainConfig.mapCenter, handled by the normal
  // rebuildMap()/buildMap() pipeline) and same zoomFactor rule as a genuine
  // style switch (1 for shape, this.configuredZoomFactor for a tile style),
  // so Reset lands on exactly what buildZoom()/buildMap() would compute
  // fresh — not just whatever Syncfusion's own zoomSettings @Input happens
  // to hold after however much manual zooming/panning happened since.
  //
  // Also re-runs the SAME container-position correction
  // scheduleLoadSettleResize() does for the very first load (see
  // triggerSettleZoomCycle()'s own comment for the full mechanism/why a
  // real zoom-in-then-zoom-out cycle specifically, not mapsOnResize() or a
  // manual refresh() replay — both confirmed live NOT to fix this) —
  // reported live in a real host integration (not this demo, which never
  // reproduces this bug at all): a "shape" map's content starting
  // scrolled slightly up inside its own container (its top edge, e.g.
  // Musandam, cut off) after clicking Reset, exactly the same symptom
  // scheduleLoadSettleResize() exists for on first mount, self-correcting
  // the instant the map is dragged/panned. That fix is deliberately
  // restricted to only the very first `loaded` (see its own comment on
  // the confirmed-live double-flash regression from running it on every
  // rebuild) — but a host page whose surrounding layout is STILL settling
  // (e.g. a tab/panel animating) can just as easily have that same
  // late-settle race land on a Reset click as on first mount, not only
  // there. Scoped to Reset specifically (not folded into onMapLoaded()
  // for every possible rebuild cause) so circular-chart-click rebuilds —
  // which already have their own normal hide-then-redraw and don't
  // exhibit this — don't regain that same double-flash. UPDATE: a
  // style-switch rebuild landing on "shape" turned out NOT to be exempt
  // after all — reported live, confirmed the same symptom reaches there
  // too (setMapStyle()'s own comment) — this class's own applyBaseMapStyle()
  // is shared by both, so setMapStyle() now runs this exact same
  // correction itself rather than that assumption being folded in here.
  private resetToConfiguredView(): void {
    this.applyBaseMapStyle(this.mapStyle);
    clearTimeout(this.resetSettleResizeTimer);
    this.resetSettleResizeTimer = setTimeout(() => {
      this.triggerSettleZoomCycle();
    }, 400);
  }

  private resetSettleResizeTimer: ReturnType<typeof setTimeout> | undefined;

  // Draws each navigation line's path from start to end instead of having
  // it simply appear — a pure-CSS stroke-dashoffset reveal over Syncfusion's
  // own rendered <path> elements (Syncfusion's NavigationLineSettings has no
  // built-in "animate the drawing" option, only animationDuration for
  // markers/layers — see nx-map-builder.service.ts's buildNavigationLines).
  // Element ids are UNVERIFIED against a live click/render in this
  // Syncfusion version (same caveat as resolveClickedGraphic's id parsing);
  // if lines don't animate, console.log the actual rendered <path> ids
  // under .map-container svg and adjust the selector below.
  private animateNavigationLines(): void {
    const host = this.elRef.nativeElement;
    const paths = host.querySelectorAll(
      'path[id*="NavigationLineIndex"]'
    ) as NodeListOf<SVGPathElement>;

    paths.forEach(path => {
      const length = path.getTotalLength();
      path.style.transition = "none";
      path.style.strokeDasharray = `${length}`;
      path.style.strokeDashoffset = `${length}`;
      // Force layout so the browser registers the dash-offset above before
      // the transition below is applied — otherwise both changes get
      // batched into one paint and there's nothing to animate from.
      path.getBoundingClientRect();
      path.style.transition = "stroke-dashoffset 1.2s ease-in-out";
      requestAnimationFrame(() => {
        path.style.strokeDashoffset = "0";
      });
    });
  }

  // Fallback for the (rare) case Syncfusion's own resize event doesn't
  // fire — delayed so it runs after Syncfusion's internal handling too,
  // for the same reason as onMapResize().
  @HostListener("window:resize")
  onWindowResize(): void {
    setTimeout(() => this.alignLayerControl(), 150);
    // A browser zoom (Ctrl +/-) is a window resize too — see
    // scheduleGeometrySettle()'s comment.
    this.scheduleGeometrySettle(WINDOW_RESIZE_SETTLE_DELAY_MS);
  }

  // Closes the layer-list panel on any click outside .layer-control OR
  // .layer-panel specifically — NOT the whole component host, which also
  // wraps the map itself; using the host element here would make clicking
  // the map a no-op instead of closing the panel. .layer-panel is checked
  // separately because it's rendered as a SIBLING of .layer-control (pinned
  // to the map's right edge independently of the button's position), not
  // nested inside it — a click on a checkbox inside the panel would
  // otherwise register as "outside" and close it immediately.
  //
  // The base-map dropdown (.basemap-panel) needs no such sibling check — it
  // IS nested inside .basemap-control, so containment on the control alone
  // covers a click on any of its own options too.
  @HostListener("document:click", ["$event"])
  onDocumentClick(event: MouseEvent): void {
    const target = event.target as Node;

    if (this.layerPanelOpen) {
      const layerControl = this.elRef.nativeElement.querySelector(".layer-control");
      const layerPanel = this.elRef.nativeElement.querySelector(".layer-panel");
      const insideControl = layerControl?.contains(target) ?? false;
      const insidePanel = layerPanel?.contains(target) ?? false;
      if (!insideControl && !insidePanel) {
        this.layerPanelOpen = false;
      }
    }

    if (this.basemapPanelOpen) {
      const basemapControl = this.elRef.nativeElement.querySelector(".basemap-control");
      if (!(basemapControl?.contains(target) ?? false)) {
        this.basemapPanelOpen = false;
      }
    }

    if (this.warningPanelOpen) {
      const warningControl = this.elRef.nativeElement.querySelector(".warning-control");
      if (!(warningControl?.contains(target) ?? false)) {
        this.warningPanelOpen = false;
      }
    }
  }

  toggleLayerPanel(): void {
    this.layerPanelOpen = !this.layerPanelOpen;
    if (this.layerPanelOpen) {
      // Recompute in case the window was resized while the panel was
      // closed (no resize listener runs the calc for a hidden element).
      this.alignLayerControl();
    }
  }

  // Positions the layer control's top/right using the REAL rendered
  // position of Syncfusion's own zoom toolbar, rather than a guessed fixed
  // offset. The toolbar's on-screen position depends on the map's rendered
  // aspect ratio (which can letterbox within its container), so a
  // hardcoded CSS offset drifts out of alignment at different viewport
  // sizes — measuring the actual element is the only reliable fix.
  private alignLayerControl(): void {
    const host = this.elRef.nativeElement;
    const toolbar = host.querySelector('[id*="Zooming_ToolBar"]') as Element | null;
    const container = host.querySelector(".map-container") as HTMLElement | null;
    if (!toolbar || !container) {
      return;
    }

    const toolbarRect = toolbar.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();

    // +2px: Syncfusion's own zoom toolbar is 41px tall but its actual
    // round buttons only fill the middle 30px of that box (~5.5px padding
    // above, ~5.5px below) — confirmed live via getBoundingClientRect() on
    // both. Our own 36px-tall square buttons (.layer-btn), aligned flush
    // to the toolbar's own top edge with no offset, sat visibly higher
    // than the round buttons' own vertical center (their bottoms nearly
    // matched, ~0.5px apart, but their tops were ~5.5px apart) — this
    // closes most of that gap so the two button styles read as sharing one
    // row instead of one looking offset from the other.
    const zoomButtonCenteringOffsetPx = 2;
    this.layerBtnTop = Math.max(0, toolbarRect.top - containerRect.top) + zoomButtonCenteringOffsetPx;
    this.layerBtnRight = Math.max(0, containerRect.right - toolbarRect.left + 8);

    // Panel spans from just under the button down to the map's actual
    // bottom edge — "available height", not a guessed vh percentage —
    // so it fills the map's own remaining vertical space and scrolls
    // internally once content exceeds that.
    const buttonHeight = 36;
    const gapBelowButton = 6;
    const bottomMargin = 8;
    this.panelTop = this.layerBtnTop + buttonHeight + gapBelowButton;
    this.panelMaxHeight = Math.max(
      120,
      containerRect.height - this.panelTop - bottomMargin
    );
  }
}
