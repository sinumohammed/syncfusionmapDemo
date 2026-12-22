import { ChangeDetectorRef, Component, EventEmitter, Input, NgZone, OnChanges, OnDestroy, Output, SimpleChanges } from "@angular/core";
import { MatDialog } from "@angular/material/dialog";
import { ColDef, ColumnApi, GridApi, GridReadyEvent } from "ag-grid-community";
import { asapScheduler, Observable, of, Subject, Subscription } from "rxjs";
import { catchError, filter, finalize, observeOn, switchMap } from "rxjs/operators";
import { LldGroup, LldGroupTypeOption, LldGroupWithSubGroups, LldSaveMessage, LldView } from "./model/nx-lld.model";
import { apiErrorMessage, LldViewSelection, NxLldService, selectedViewId } from "./services/nx-lld.service";
import { LldGroupDialogData, NxLldGroupDialogComponent } from "./nx-lld-group-dialog.component";
import { LldConfirmDialogData, NxLldConfirmDialogComponent } from "./nx-lld-confirm-dialog.component";
import { LldRowActionsCellParams, NxLldRowActionsCellComponent } from "./nx-lld-row-actions-cell.component";

// The Groups tab: the picked view's groups, with Add / Edit / Delete. Gets
// the pick as the host passes it, {"LDID":[21]}; loads the view's details
// itself for its name (heading and the group popup), reloading them when
// that view is saved (NxLldService.viewSaved$).
@Component({
  selector: "app-nx-lld-groups",
  templateUrl: "./nx-lld-groups.component.html",
  styleUrls: ["./nx-lld-tab.scss"]
})
export class NxLldGroupsComponent implements OnChanges, OnDestroy {
  // {"LDID":[21]} — a JSON string or the parsed object.
  @Input() viewSelection: string | LldViewSelection | null = null;
  // TODO(host): the logged-in user's API token.
  @Input() token = "";
  // The add / edit / delete permission — ONE value shared by every LLD
  // component through NxLldService (hasPermission$), so the host can bind
  // it on whichever component it renders, or call setHasPermission().
  // Reads the shared value; false (the default) makes the tab
  // read-only: no Add Group button, no Edit / Delete icons.
  @Input() set hasPermission(value: boolean) {
    this.lldService.setHasPermission(value);
  }
  get hasPermission(): boolean {
    return this.permitted;
  }
  private permitted = false;

  // GetLDGroupTypes (label GroupType, value ElementTypeId) — for the Type
  // column; empty until they load.
  typeOptions: LldGroupTypeOption[] = [];
  // The server's answer to every group add / edit / delete — StatusMessage
  // on success ("Updated successfully."), the error otherwise — for the
  // host's toast: (statusMessage)="toast.show($event.message, ...)".
  @Output() readonly statusMessage = new EventEmitter<LldSaveMessage>();
  // An Edit fetching its group, or a Delete running.
  busy = false;
  viewId: number | null = null;
  view: LldView | null = null;
  groups: LldGroupWithSubGroups[] = [];
  loading = false;

  // switchMap drops a still-running fetch for a view that's no longer picked.
  private readonly groupsRequest$ = new Subject<number | null>();
  private readonly viewRequest$ = new Subject<number | null>();
  private readonly groupTypesRequest$ = new Subject<void>();
  private readonly subscriptions = new Subscription();
  private gridApi: GridApi | null = null;
  private columnApi: ColumnApi | null = null;

  // The groups grid (AG Grid). Rows come in display order (by Order) —
  // the user can still sort by any column.
  readonly defaultColDef: ColDef = { resizable: true, sortable: true, suppressMovable: true };
  readonly columnDefs: ColDef<LldGroupWithSubGroups>[] = [
    { field: "order", headerName: "Order", width: 90 },
    { field: "name", headerName: "Group", flex: 1, minWidth: 160, cellClass: "nx-lld-grid-strong" },
    // Shows the type's name (GroupType) for the saved ElementTypeId.
    { field: "type", headerName: "Type", width: 160, valueFormatter: p => this.typeLabel(p.value) },
    { field: "description", headerName: "Description", flex: 2, minWidth: 200, valueFormatter: p => p.value || "—" },
    { field: "isVisible", headerName: "Visible", width: 100, valueFormatter: p => (p.value ? "Yes" : "No") },
    { colId: "subGroups", headerName: "Sub-groups", width: 120, valueGetter: p => p.data?.seriesSubGroups.length ?? 0 },
    {
      colId: "actions",
      headerName: "",
      width: 100,
      sortable: false,
      resizable: false,
      cellRenderer: NxLldRowActionsCellComponent,
      cellRendererParams: {
        editLabel: "Edit group",
        deleteLabel: "Delete group",
        // AG Grid can raise these outside Angular's zone.
        onEdit: (group: LldGroupWithSubGroups) => this.zone.run(() => this.editGroup(group)),
        onDelete: (group: LldGroupWithSubGroups) => this.zone.run(() => this.deleteGroup(group))
      } as Partial<LldRowActionsCellParams<LldGroupWithSubGroups>>
    }
  ];

  // Rows keyed by GroupID, so a reload keeps the grid's sort / scroll.
  readonly rowId = (p: { data: LldGroupWithSubGroups }) => String(p.data.id);

  constructor(
    private lldService: NxLldService,
    private dialog: MatDialog,
    private cdr: ChangeDetectorRef,
    private zone: NgZone
  ) {
    this.subscriptions.add(
      this.lldService.saveMessage$
        .pipe(filter(message => message.item === "group"))
        .subscribe(message => this.refresh(() => this.statusMessage.emit(message)))
    );
    // observeOn(asap): applied on the next tick, not mid-check.
    this.permitted = this.lldService.hasPermission;
    this.subscriptions.add(
      this.lldService.hasPermission$.pipe(observeOn(asapScheduler)).subscribe(value =>
        this.refresh(() => {
          this.permitted = value;
          this.showActionsColumn();
        })
      )
    );
    this.subscriptions.add(
      this.groupsRequest$
        .pipe(
          switchMap((viewId: number | null): Observable<LldGroupWithSubGroups[]> => {
            if (viewId == null) {
              return of([]);
            }
            this.loading = true;
            return this.lldService.getGroups(viewId, this.token).pipe(
              catchError((err: unknown) => {
                console.error("[LLD] GetGroups failed:", apiErrorMessage(err), err);
                return of<LldGroupWithSubGroups[]>([]);
              }),
              finalize(() => this.refresh(() => (this.loading = false)))
            );
          })
        )
        .subscribe(groups => this.refresh(() => this.setGroups(groups)))
    );
    this.subscriptions.add(
      this.viewRequest$
        .pipe(
          switchMap(
            (viewId: number | null): Observable<LldView | null> =>
              viewId == null
                ? of(null)
                : this.lldService.getViewDetails(viewId, this.token).pipe(
                    catchError((err: unknown) => {
                      console.error("[LLD] GetLDViewDetails failed:", apiErrorMessage(err), err);
                      return of<LldView | null>(null);
                    })
                  )
          )
        )
        .subscribe((view: LldView | null) => this.refresh(() => (this.view = view)))
    );
    // Types that arrive after the rows: AG Grid doesn't re-format cells it
    // has already drawn on its own. Loaded on the first change, once the
    // token is bound.
    this.subscriptions.add(
      this.groupTypesRequest$
        .pipe(
          switchMap(() =>
            this.lldService.getGroupTypes(this.token).pipe(
              catchError((err: unknown) => {
                console.error("[LLD] GetLDGroupTypes failed:", apiErrorMessage(err), err);
                return of<LldGroupTypeOption[]>([]);
              })
            )
          )
        )
        .subscribe(options =>
          this.refresh(() => {
            this.typeOptions = options;
            this.gridApi?.refreshCells({ columns: ["type"], force: true });
          })
        )
    );
    // This view was just edited — its name may have changed.
    this.subscriptions.add(
      this.lldService.viewSaved$
        .pipe(filter((id: number | null) => id != null && id === this.viewId))
        .subscribe(() => this.viewRequest$.next(this.viewId))
    );
  }

  ngOnChanges(changes: SimpleChanges): void {
    // Again only if the first fetch failed (an empty list).
    if (!this.typeOptions.length) {
      this.groupTypesRequest$.next();
    }
    if (changes["viewSelection"]) {
      const id = selectedViewId(this.viewSelection);
      if (id !== this.viewId) {
        this.viewId = id;
        this.view = null;
        this.setGroups([]);
        this.viewRequest$.next(id);
        this.reload();
      }
    }
  }

  ngOnDestroy(): void {
    this.subscriptions.unsubscribe();
  }

  addGroup(): void {
    this.openGroupDialog();
  }

  // The type's name for a TypeID — the id itself when it's not in the list.
  typeLabel(type: number | string | null): string {
    if (type == null || type === "") {
      return "—";
    }
    return this.typeOptions.find(o => o.value === Number(type))?.label ?? String(type);
  }

  onGridReady(event: GridReadyEvent): void {
    this.gridApi = event.api;
    this.columnApi = event.columnApi;
    this.showActionsColumn();
  }

  // The Edit / Delete column only for a user with permission.
  private showActionsColumn(): void {
    this.columnApi?.setColumnVisible("actions", this.hasPermission);
  }

  // No groups removes the grid (*ngIf) — and its API with it.
  private setGroups(groups: LldGroupWithSubGroups[]): void {
    this.groups = groups;
    if (!groups.length) {
      this.gridApi = null;
      this.columnApi = null;
    }
  }

  // Opens with the group's own details (GetLDGroupDetails with its GID).
  editGroup(group: LldGroup): void {
    if (!this.hasPermission || this.busy || !this.view || this.viewId == null) {
      return;
    }
    this.busy = true;
    this.lldService
      .getGroup(this.viewId, group.id!, this.token)
      .pipe(finalize(() => this.refresh(() => (this.busy = false))))
      .subscribe({
        next: details => this.refresh(() => this.openGroupDialog(details)),
        error: (err: unknown) => console.error("[LLD] GetLDGroupDetails failed:", apiErrorMessage(err), err)
      });
  }

  deleteGroup(group: LldGroupWithSubGroups): void {
    if (!this.hasPermission || this.busy) {
      return;
    }
    const children = group.seriesSubGroups.length
      ? ` Its ${group.seriesSubGroups.length} sub-group(s) will be deleted too.`
      : "";
    this.dialog
      .open<NxLldConfirmDialogComponent, LldConfirmDialogData, boolean>(NxLldConfirmDialogComponent, {
        data: { title: "Delete Group", message: `Delete group "${group.name}"?${children}` }
      })
      .afterClosed()
      .subscribe(confirmed => {
        if (confirmed) {
          // The full model, only IsDeleted set (see NxLldService.deleteGroup).
          const { subGroups, seriesSubGroups, ...model } = group;
          this.refresh(() => (this.busy = true));
          this.lldService
            .deleteGroup(model, this.token)
            .pipe(finalize(() => this.refresh(() => (this.busy = false))))
            .subscribe({
              next: () => this.reload(),
              error: (err: unknown) => console.error("[LLD] SaveLDGroup (delete) failed:", apiErrorMessage(err), err)
            });
        }
      });
  }

  // Needs the view's details (the popup shows its name).
  private openGroupDialog(group?: LldGroup): void {
    if (!this.hasPermission || !this.view) {
      return;
    }
    this.dialog
      .open<NxLldGroupDialogComponent, LldGroupDialogData, LldGroup>(NxLldGroupDialogComponent, {
        width: "420px",
        data: { group, view: this.view, token: this.token, nextOrder: this.nextOrder() }
      })
      .afterClosed()
      .subscribe(saved => {
        if (saved) {
          this.reload();
        }
      });
  }

  // A new group goes after the last one.
  private nextOrder(): number {
    return this.groups.reduce((max, g) => Math.max(max, g.order ?? 0), 0) + 1;
  }

  private reload(): void {
    this.groupsRequest$.next(this.viewId);
  }

  // The host can sit this inside an OnPush parent, or finish its HTTP calls
  // outside Angular's zone — either way an async result alone wouldn't
  // redraw. Every async update goes through here: back in the zone, marked
  // for check.
  private refresh(update: () => void): void {
    this.zone.run(() => {
      update();
      this.cdr.markForCheck();
    });
  }
}
