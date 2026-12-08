import { ChangeDetectorRef, Component, Input, NgZone, OnChanges, OnDestroy, SimpleChanges } from "@angular/core";
import { Observable, of, Subject, Subscription } from "rxjs";
import { catchError, filter, switchMap } from "rxjs/operators";
import { LldView } from "./model/nx-lld.model";
import { apiErrorMessage, LldViewSelection, NxLldService, selectedViewId } from "./services/nx-lld.service";

// How many station chips fit before "+N" (the rest in its tooltip).
const LLD_STATIONS_SHOWN = 2;

// The picked view's stations, compact, for the right end of the tab header
// — seen from every tab. Loads the view's details itself (GetLDViewDetails,
// cached per view) and reloads when that view is saved.
@Component({
  selector: "app-nx-lld-view-stations",
  template: `
    <span class="nx-lld-stations" *ngIf="stations.length">
      <span class="nx-lld-stations-label">Stations</span>
      <span class="nx-lld-stations-chip" *ngFor="let s of shown" [title]="s">{{ s }}</span>
      <span
        class="nx-lld-stations-chip nx-lld-stations-more"
        *ngIf="hidden.length"
        [matTooltip]="hidden.join(', ')"
        matTooltipPosition="below"
        tabindex="0"
        >+{{ hidden.length }}</span
      >
    </span>
  `,
  styles: [
    `
      :host {
        display: inline-flex;
        align-items: center;
        min-width: 0;
      }
      .nx-lld-stations {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        min-width: 0;
        white-space: nowrap;
        font-size: 12px;
      }
      .nx-lld-stations-label {
        margin-right: 2px;
        font-weight: 600;
        color: #6b7280;
      }
      .nx-lld-stations-chip {
        overflow: hidden;
        max-width: 140px;
        padding: 1px 8px;
        border-radius: 10px;
        background: #eef2ff;
        color: #3730a3;
        text-overflow: ellipsis;
      }
      .nx-lld-stations-more {
        overflow: visible;
        background: #e5e7eb;
        color: #374151;
        cursor: help;
      }
      .nx-lld-stations-more:hover,
      .nx-lld-stations-more:focus {
        outline: none;
        background: #d1d5db;
      }
    `
  ]
})
export class NxLldViewStationsComponent implements OnChanges, OnDestroy {
  // {"LDID":[21]} — a JSON string or the parsed object.
  @Input() viewSelection: string | LldViewSelection | null = null;
  // TODO(host): the logged-in user's API token.
  @Input() token = "";

  stations: string[] = [];
  private viewId: number | null = null;
  private readonly request$ = new Subject<number | null>();
  private readonly subscriptions = new Subscription();

  constructor(private lldService: NxLldService, private cdr: ChangeDetectorRef, private zone: NgZone) {
    this.subscriptions.add(
      this.request$
        .pipe(
          switchMap(
            (id: number | null): Observable<LldView | null> =>
              id == null
                ? of(null)
                : this.lldService.getViewDetails(id, this.token).pipe(
                    catchError((err: unknown) => {
                      console.error("[LLD] GetLDViewDetails failed:", apiErrorMessage(err), err);
                      return of<LldView | null>(null);
                    })
                  )
          )
        )
        .subscribe(view => this.refresh(() => (this.stations = view?.stationNames ?? [])))
    );
    // This view was just edited — its stations may have changed.
    this.subscriptions.add(
      this.lldService.viewSaved$
        .pipe(filter((id: number | null) => id != null && id === this.viewId))
        .subscribe(() => this.request$.next(this.viewId))
    );
  }

  get shown(): string[] {
    return this.stations.slice(0, LLD_STATIONS_SHOWN);
  }

  // The rest — behind "+N", listed in its tooltip.
  get hidden(): string[] {
    return this.stations.slice(LLD_STATIONS_SHOWN);
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes["viewSelection"]) {
      const id = selectedViewId(this.viewSelection);
      if (id !== this.viewId) {
        this.viewId = id;
        this.stations = [];
        this.request$.next(id);
      }
    }
  }

  ngOnDestroy(): void {
    this.subscriptions.unsubscribe();
  }

  private refresh(update: () => void): void {
    this.zone.run(() => {
      update();
      this.cdr.markForCheck();
    });
  }
}
