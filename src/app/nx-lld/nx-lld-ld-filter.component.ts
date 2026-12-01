import { ChangeDetectorRef, Component, EventEmitter, Input, NgZone, OnChanges, OnDestroy, Output, SimpleChanges } from "@angular/core";
import { Observable, of, Subject, Subscription } from "rxjs";
import { catchError, finalize, map, switchMap } from "rxjs/operators";
import { LldLdData, LldLdDataRequest, LldLdFilterConfig, LldLdSelection, LldPeriodType } from "./model/nx-lld.model";
import { apiErrorMessage, NxLldService } from "./services/nx-lld.service";

// The editable values sent with a fetch — null for the stored ones.
interface LldLdValues {
  bsw: number | null;
  tgor: number | null;
  manualRf: boolean;
  rf: number | null;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// The LLD viewer's filter bar, shared by the Daily LD and Monthly LD tabs
// (its config.PeriodType). For the view and unit picked in the header it fetches the
// LD data (NxLldService.getLdData) and shows it: BSW / TGOR / RF in
// editable boxes, Minimum Bar, deferments etc. on the right.
//   - view / unit / date change, Apply, Reset -> the call, RefreshCache false
//   - the right-hand refresh icon            -> the same call, RefreshCache true
//   - the icon by the date only clears the picked date (-> the latest,
//     the server's Refresh Date)
// Every call is a submit — view / unit / period / date change, Apply, Reset
// and the right-hand refresh: once its answer arrives, `submitted` emits
// the whole selection (LldLdSelection) — the parent keeps it and
// hands it to the screens below, like nx-circular-chart's sublayersSelected.
@Component({
  selector: "app-nx-lld-ld-filter",
  templateUrl: "./nx-lld-ld-filter.component.html",
  styleUrls: ["./nx-lld-ld-filter.component.scss"]
})
export class NxLldLdFilterComponent implements OnChanges, OnDestroy {
  // The header's pick, as the other LLD tabs get it: '{"LDID":[21]}'.
  @Input() viewSelection: string | null = null;
  // The header's Unit Type ("oil").
  @Input() unit: string | null = null;
  // Its own configuration: Daily or Monthly comes from here, not the parent.
  @Input() config: LldLdFilterConfig | null = null;
  // TODO(host): the logged-in user's API token.
  @Input() token = "";
  // The last submitted selection (the parent's copy) — a tab rebuilt on
  // switching back starts from it instead of the defaults.
  @Input() selection: LldLdSelection | null = null;
  @Output() readonly submitted = new EventEmitter<LldLdSelection>();

  readonly PeriodType = LldPeriodType;

  // config.PeriodType, Daily when it's missing. Number() in case the host's
  // config carries it as a string ("2").
  get periodType(): LldPeriodType {
    return periodTypeOf(this.config);
  }

  // The picker's value: "yyyy-MM-dd" (Daily) or "yyyy-MM" (Monthly); null
  // until picked or filled from the Refresh Date.
  date: string | null = null;
  bsw: number | null = null;
  tgor: number | null = null;
  manualRf = false;
  rf: number | null = null;
  data: LldLdData | null = null;
  error: string | null = null;
  // A counter, not a flag: a replaced fetch's finalize runs after the new
  // one has started (switchMap), and mustn't end its loader.
  private pending = 0;
  get loading(): boolean {
    return this.pending > 0;
  }

  private viewId: number | null = null;
  // Whether `date` was picked (sent) or only shows the Refresh Date (not
  // sent, so the server keeps answering with its latest).
  private datePicked = false;
  private lastRequest: LldLdDataRequest | null = null;
  private readonly fetch$ = new Subject<LldLdDataRequest>();
  private readonly fetchSub: Subscription;

  constructor(private lldService: NxLldService, private cdr: ChangeDetectorRef, private zone: NgZone) {
    // switchMap: a newer pick drops the answer still on its way.
    this.fetchSub = this.fetch$
      .pipe(
        switchMap((request: LldLdDataRequest) => {
          this.refresh(() => {
            this.pending++;
            this.error = null;
          });
          return this.lldService.getLdData(request, this.token).pipe(
            map((data: LldLdData) => ({ request, data })),
            catchError((err: unknown) => {
              console.error("[LLD] LD data failed:", apiErrorMessage(err), err);
              this.refresh(() => (this.error = apiErrorMessage(err)));
              return of(null);
            }),
            finalize(() => this.refresh(() => this.pending--))
          );
        })
      )
      .subscribe(result => result && this.refresh(() => this.applyData(result.request, result.data)));
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes.viewSelection || changes.unit || changes.config) {
      const previousType = changes.config ? periodTypeOf(changes.config.previousValue) : this.periodType;
      if (changes.config && !changes.config.firstChange && previousType !== this.periodType) {
        this.date = this.datePicked ? toPickerDate(toApiDate(this.date, previousType), this.periodType) : null;
      }
      this.viewId = parseViewId(this.viewSelection);
      const restored = Object.values(changes).some(c => c.firstChange) ? this.restore() : null;
      if (restored) {
        this.send(restored, false);
      } else {
        this.load(false);
      }
    }
  }

  ngOnDestroy(): void {
    this.fetchSub.unsubscribe();
  }

  get canFetch(): boolean {
    return this.viewId != null && !!this.unit;
  }

  get canApply(): boolean {
    return this.canFetch && !this.loading && isNumber(this.bsw) && isNumber(this.tgor) && (!this.manualRf || isNumber(this.rf));
  }

  get refreshDateLabel(): string {
    return formatDate(this.data?.refreshDate ?? null, this.periodType);
  }

  onDateChange(value: string): void {
    this.date = value || null;
    this.datePicked = !!this.date;
    this.load(false);
  }

  // Clears the picked date: the server answers for its latest (Refresh Date).
  clearDate(): void {
    this.date = null;
    this.datePicked = false;
    this.load(false);
  }

  apply(): void {
    if (this.canApply) {
      this.send({ bsw: this.bsw, tgor: this.tgor, manualRf: this.manualRf, rf: this.manualRf ? this.rf : null }, false);
    }
  }

  // Back to the stored values: no manual BSW / TGOR / RF.
  reset(): void {
    if (this.canFetch && !this.loading) {
      this.manualRf = false;
      this.send({ bsw: null, tgor: null, manualRf: false, rf: null }, false);
    }
  }

  // The same call as last time, recalculated (RefreshCache true).
  refreshCache(): void {
    if (this.lastRequest && this.canFetch && !this.loading) {
      this.fetch$.next({ ...this.lastRequest, RefreshCache: true });
    }
  }

  onManualRfChange(): void {
    if (!this.manualRf) {
      this.rf = this.data?.rf ?? null;
    }
  }

  // A view / unit / date change: the stored values for the new pick.
  private load(refreshCache: boolean): void {
    this.send({ bsw: null, tgor: null, manualRf: false, rf: null }, refreshCache);
  }

  private send(values: LldLdValues, refreshCache: boolean): void {
    if (!this.canFetch) {
      this.data = null;
      this.lastRequest = null;
      return;
    }
    const request: LldLdDataRequest = {
      LDID: this.viewId!,
      Unit: this.unit!,
      PeriodType: this.periodType,
      Date: this.datePicked ? toApiDate(this.date, this.periodType) : null,
      BSW: values.bsw,
      TGOR: values.tgor,
      IsManualRF: values.manualRf,
      RF: values.rf,
      RefreshCache: refreshCache
    };
    this.lastRequest = request;
    this.fetch$.next(request);
  }

  // Fills the boxes from the answer (what the server used), the picker from
  // the Refresh Date when nothing was picked; then emits the selection.
  private applyData(request: LldLdDataRequest, data: LldLdData): void {
    this.data = data;
    this.bsw = data.bsw;
    this.tgor = data.tgor;
    this.rf = data.rf;
    this.manualRf = request.IsManualRF;
    if (!this.datePicked) {
      this.date = toPickerDate(data.refreshDate, this.periodType);
    }
    const selection: LldLdSelection = {
      periodType: request.PeriodType,
      viewId: request.LDID,
      unit: request.Unit,
      date: request.Date ?? toApiDate(toPickerDate(data.refreshDate, request.PeriodType), request.PeriodType),
      bsw: data.bsw,
      tgor: data.tgor,
      manualRf: request.IsManualRF,
      rf: data.rf,
      data
    };
    // TEMP: to check what the screens below get while testing — remove afterwards.
    console.log("[LLD] LD filter emitted", selection);
    this.submitted.emit(selection);
  }

  // A rebuilt tab: the date and values of the last submit, when it was for
  // the same view, unit and period — null otherwise.
  private restore(): LldLdValues | null {
    const s = this.selection;
    if (!s || s.viewId !== this.viewId || s.unit !== this.unit || s.periodType !== this.periodType) {
      return null;
    }
    this.date = toPickerDate(s.date, this.periodType);
    this.datePicked = !!this.date;
    return { bsw: s.bsw, tgor: s.tgor, manualRf: s.manualRf, rf: s.manualRf ? s.rf : null };
  }

  private refresh(update: () => void): void {
    this.zone.run(() => {
      update();
      this.cdr.markForCheck();
    });
  }
}

function periodTypeOf(config: LldLdFilterConfig | null | undefined): LldPeriodType {
  return Number(config?.PeriodType) === LldPeriodType.Monthly ? LldPeriodType.Monthly : LldPeriodType.Daily;
}

function parseViewId(viewSelection: string | null): number | null {
  try {
    const id = JSON.parse(viewSelection ?? "null")?.LDID?.[0];
    return typeof id === "number" ? id : null;
  } catch {
    return null;
  }
}

function isNumber(value: number | null): boolean {
  return value != null && !isNaN(value);
}

// "2026-10-31T00:00:00" / "2026-10-31" / "2026-10" -> the picker's value.
function toPickerDate(value: string | null, periodType: LldPeriodType): string | null {
  const ymd = /^(\d{4})-(\d{2})(?:-(\d{2}))?/.exec(value ?? "");
  if (!ymd) {
    return null;
  }
  return periodType === LldPeriodType.Monthly ? `${ymd[1]}-${ymd[2]}` : `${ymd[1]}-${ymd[2]}-${ymd[3] ?? "01"}`;
}

// The picker's value -> "yyyy-MM-dd" (a month -> its 1st).
// TODO(host): the date format the API takes.
function toApiDate(value: string | null, periodType: LldPeriodType): string | null {
  const picked = toPickerDate(value, LldPeriodType.Daily);
  if (!picked) {
    return null;
  }
  return periodType === LldPeriodType.Monthly ? `${picked.slice(0, 7)}-01` : picked;
}

// "Oct-2026" (Monthly) / "31-Oct-2026" (Daily).
function formatDate(value: string | null, periodType: LldPeriodType): string {
  const ymd = /^(\d{4})-(\d{2})-(\d{2})/.exec(value ?? "");
  if (!ymd) {
    return "";
  }
  const month = `${MONTHS[+ymd[2] - 1]}-${ymd[1]}`;
  return periodType === LldPeriodType.Monthly ? month : `${ymd[3]}-${month}`;
}
