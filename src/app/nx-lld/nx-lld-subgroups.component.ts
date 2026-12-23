import { ChangeDetectorRef, Component, EventEmitter, Input, NgZone, OnChanges, OnDestroy, Output, SimpleChanges } from "@angular/core";
import { MatDialog } from "@angular/material/dialog";
import { GridApi, GridReadyEvent, ICellRendererParams } from "ag-grid-community";
import { asapScheduler, concat, from, Observable, of, Subject, Subscription } from "rxjs";
import { catchError, concatMap, filter, finalize, map, observeOn, switchMap } from "rxjs/operators";
import { groupTypeId, LldGroup, LldGroupTypeOption, LldGroupWithSubGroups, LldSaveItem, LldSaveMessage, LldSeries, LldSeriesSubGroup, toStatusSeries } from "./model/nx-lld.model";
import { apiErrorMessage, LldViewSelection, NxLldService, selectedViewId } from "./services/nx-lld.service";
import { LldSeriesSubGroupDialogData, NxLldSeriesSubGroupDialogComponent } from "./nx-lld-series-subgroup-dialog.component";
import { LldConfirmDialogData, NxLldConfirmDialogComponent } from "./nx-lld-confirm-dialog.component";
import { chipCell, formatNumber, roleCell, seriesCell, spinnerCell, visibleCell } from "./nx-lld-grid-cells";
// TODO(host): the host's own ColumnConfig and SharedCommonService (see the stand-ins).
import { ColumnConfig, ValueType } from "./stand-ins/column-config.model";
import { SharedCommonService } from "./stand-ins/shared-common.service";

// The Group dropdown's "All" — 0 like GetLDGroupDetails' GID 0. Not null:
// mat-select treats a null option as "no selection" and shows it empty.
export const LLD_ALL_GROUPS = 0;

// What a view's load brings, step by step: its groups (GetLDGroupDetails),
// then each group's sub-groups (GetLDSubGroupDetails?GID=), then done.
type LldSubGroupsLoad =
  | { kind: "groups"; groups: LldGroupWithSubGroups[] }
  | { kind: "subGroups"; groupId: number; subGroups: LldSeriesSubGroup[] }
  | { kind: "done" };

// A sub-group row with the group it belongs to and its series.
export interface LldSubGroupRow {
  subGroup: LldSeriesSubGroup;
  group: LldGroupWithSubGroups;
  series: LldSeries | null;
}

// One <nibras-table> row: the row's values flat (what the columns'
// fieldName read), plus the row itself for Edit / Delete.
export interface LldSubGroupGridRow {
  id: number | null;
  groupName: string;
  typeName: string;
  equipmentName: string;
  isPrimary: boolean | null;
  serviceType: string | null;
  capacity: number | null;
  series: LldSeries | null;
  isVisible: boolean;
  startYear: number | null;
  row: LldSubGroupRow;
}

// The Sub-groups tab ("Equipment Sub-groups Mapping"): a Group dropdown
// (All, or one of the view's groups) and its sub-groups. Add Sub-group
// works either way — the popup (NxLldSeriesSubGroupDialogComponent) has its
// own Group dropdown, pre-selected with the tab's pick. Gets the picked view
// as the host passes it, {"LDID":[21]}. (The view's stations are shown at
// the tab header — NxLldViewStationsComponent.)
@Component({
  selector: "app-nx-lld-subgroups",
  templateUrl: "./nx-lld-subgroups.component.html",
  styleUrls: ["./nx-lld-tab.scss"]
})
export class NxLldSubGroupsComponent implements OnChanges, OnDestroy {
  // {"LDID":[21]} — a JSON string or the parsed object.
  @Input() viewSelection: string | LldViewSelection | null = null;
  // TODO(host): the logged-in user's API token.
  @Input() token = "";
  // The add / edit / delete permission — ONE value shared by every LLD
  // component through NxLldService (hasPermission$). False (the default)
  // hides Add Sub-group and the Edit / Delete icons.
  @Input() set hasPermission(value: boolean) {
    this.lldService.setHasPermission(value);
  }
  // <nibras-table>'s rows and columns (the Edit / Delete columns only with
  // the permission).
  gridRows: LldSubGroupGridRow[] = [];
  columnDefs: ColumnConfig[] = this.buildColumns();
  readonly defaultColDef = { resizable: true };
  private gridApi: GridApi | null = null;
  get hasPermission(): boolean {
    return this.permitted;
  }
  private permitted = false;
  // The server's answer to every add / edit / delete made from this tab
  // (its popup included) — StatusMessage on success ("Updated
  // successfully."), the error otherwise — for the host's toast:
  //   (statusMessage)="toast.show($event.message, $event.status ? 'success' : 'error')"
  @Output() readonly statusMessage = new EventEmitter<LldSaveMessage>();

  readonly allGroups = LLD_ALL_GROUPS;
  viewId: number | null = null;
  groups: LldGroupWithSubGroups[] = [];
  selectedGroupId: number = LLD_ALL_GROUPS;
  // Rebuilt only when the groups, the pick or the series change — a getter
  // would hand *ngFor new rows on every check and swallow button clicks.
  rows: LldSubGroupRow[] = [];
  // GetLDGroupTypes — the group's type name and its Id for GetLDSeries.
  typeOptions: LldGroupTypeOption[] = [];
  // Every series met so far, by id — for the rows' series names / colours.
  readonly seriesById = new Map<number, LldSeries>();
  loading = false;
  busy = false;
  // The row whose Edit is loading its details (spinner on its icon), and
  // that load's failure.
  openingId: number | null = null;
  actionError = "";
  // Which sub-groups this tab lists and saves: false here; the Future tab
  // (NxLldFldComponent, a subclass) sets true — GetLDSubGroupDetails'
  // IsFLD. And what its rows are called in messages.
  protected readonly isFLD: boolean = false;
  protected readonly itemLabel: LldSaveItem = "sub-group";

  // switchMap drops a still-running fetch for a view that's no longer picked.
  private readonly groupsRequest$ = new Subject<number | null>();
  private readonly subscriptions = new Subscription();

  constructor(protected lldService: NxLldService, protected dialog: MatDialog, private cdr: ChangeDetectorRef, private zone: NgZone) {
    // observeOn(asap): applied on the next tick, not mid-check.
    this.permitted = this.lldService.hasPermission;
    this.columnDefs = this.buildColumns();
    this.subscriptions.add(
      this.lldService.hasPermission$.pipe(observeOn(asapScheduler)).subscribe(value =>
        this.refresh(() => {
          if (value !== this.permitted) {
            this.permitted = value;
            this.columnDefs = this.buildColumns();
          }
        })
      )
    );
    // Only this tab's items: sub-groups here, future equipment in the Future
    // tab (itemLabel — read at emit time, after the subclass set it).
    this.subscriptions.add(
      this.lldService.saveMessage$
        .pipe(filter(message => message.item === this.itemLabel))
        .subscribe(message => this.refresh(() => this.statusMessage.emit(message)))
    );
    this.subscriptions.add(
      this.groupsRequest$
        .pipe(
          switchMap((viewId: number | null): Observable<LldSubGroupsLoad> => {
            if (viewId == null) {
              return from<LldSubGroupsLoad[]>([{ kind: "groups", groups: [] }, { kind: "done" }]);
            }
            this.loading = true;
            return this.lldService.getGroups(viewId, this.token).pipe(
              catchError((err: unknown) => {
                console.error("[LLD] GetGroups failed:", apiErrorMessage(err), err);
                return of<LldGroupWithSubGroups[]>([]);
              }),
              switchMap(groups => this.loadSubGroups(groups)),
              finalize(() => this.refresh(() => (this.loading = false)))
            );
          })
        )
        .subscribe(load => this.refresh(() => this.applyLoad(load)))
    );
  }

  get selectedGroup(): LldGroupWithSubGroups | null {
    return this.groups.find(g => g.id === this.selectedGroupId) ?? null;
  }

  onGridReady(event: GridReadyEvent): void {
    this.gridApi = event?.api ?? null;
  }

  // The Sub-groups columns; the Future tab overrides (see NxLldFldComponent).
  protected buildColumns(): ColumnConfig[] {
    return [
      { fieldName: "groupName", headerName: "Group", flex: 1, minWidth: 120, cellClass: "nx-lld-cell-strong" },
      { fieldName: "typeName", headerName: "Equipment Type", width: 150, cellRenderer: (p: ICellRendererParams) => chipCell(p.value) },
      { fieldName: "equipmentName", headerName: "Equipment", flex: 1, minWidth: 120, valueFormatter: p => p.value || "—" },
      { fieldName: "isPrimary", headerName: "Service Role", width: 130, cellRenderer: (p: ICellRendererParams) => roleCell(p.value) },
      { fieldName: "serviceType", headerName: "Capacity Type", width: 130, cellRenderer: (p: ICellRendererParams) => chipCell(p.value) },
      { fieldName: "capacity", headerName: "Capacity", dataType: ValueType.Number, width: 110, cellClass: "nx-lld-cell-num", valueFormatter: p => formatNumber(p.value) },
      { fieldName: "series", headerName: "Status", width: 130, isSortable: false, cellRenderer: (p: ICellRendererParams) => seriesCell(p.value) },
      { fieldName: "isVisible", headerName: "Visible", width: 90, cellClass: "nx-lld-cell-center", cellRenderer: (p: ICellRendererParams) => visibleCell(p.value) },
      ...this.actionColumns()
    ];
  }

  // Edit / Delete — the host's icon cell (SharedCommonService); Edit shows a
  // spinner while its row's details load. Only with the permission.
  protected actionColumns(): ColumnConfig[] {
    if (!this.permitted) {
      return [];
    }
    return ["edit", "delete"].map(colId => ({
      colId,
      width: 50,
      isSortable: false,
      enableColumnFilter: false,
      cellRenderer: this.actionCellRenderer()
    }));
  }

  private actionCellRenderer() {
    return (params: ICellRendererParams) => {
      const data = params?.data as LldSubGroupGridRow | undefined;
      const colId = params?.colDef?.colId;
      if (!data || (colId !== "edit" && colId !== "delete")) {
        return "";
      }
      if (colId === "edit" && this.openingId != null && this.openingId === data.id) {
        return spinnerCell();
      }
      return SharedCommonService.createEditableCell(params, true, () => this.onActionClick(colId, data), colId);
    };
  }

  // The grid's click comes outside Angular's zone — back in, or nothing
  // redraws (the popup wouldn't open).
  private onActionClick(colId: string, data: LldSubGroupGridRow): void {
    this.zone.run(() => {
      if (colId === "edit") {
        this.editSubGroup(data.row);
      } else if (colId === "delete") {
        this.deleteSubGroup(data.row);
      }
    });
  }

  // Edit's spinner on / off.
  private refreshEditCells(): void {
    this.gridApi?.refreshCells({ columns: ["edit"], force: true });
  }

  onGroupChange(groupId: number): void {
    this.selectedGroupId = groupId;
    this.updateRows();
  }

  ngOnChanges(changes: SimpleChanges): void {
    // Again only if the first fetch failed (an empty list).
    if (!this.typeOptions.length) {
      this.loadGroupTypes();
    }
    if (changes["viewSelection"]) {
      const id = selectedViewId(this.viewSelection);
      if (id !== this.viewId) {
        this.viewId = id;
        this.groups = [];
        this.selectedGroupId = LLD_ALL_GROUPS;
        this.updateRows();
        this.reload();
      }
    }
  }

  ngOnDestroy(): void {
    this.subscriptions.unsubscribe();
    this.seriesLoad.unsubscribe();
  }

  typeName(group: LldGroupWithSubGroups): string {
    if (group.type == null) {
      return "";
    }
    return this.typeOptions.find(o => o.value === Number(group.type))?.label ?? String(group.type);
  }

  // The popup's Group is pre-selected with the tab's pick (none under All).
  addSubGroup(): void {
    this.openDialog(this.selectedGroup?.id ?? null);
  }

  // The sub-group's details first (GetLDSubGroupDetails with GID + SGID),
  // then the popup — with the row's own group (under All the dropdown
  // doesn't name it).
  editSubGroup(row: LldSubGroupRow): void {
    const groupId = row.group.id;
    const id = row.subGroup.id;
    if (!this.hasPermission || this.busy || groupId == null || id == null) {
      return;
    }
    this.refresh(() => {
      this.busy = true;
      this.openingId = id;
      this.actionError = "";
      this.refreshEditCells();
    });
    this.lldService
      .getSeriesSubGroup(groupId, id, this.token, this.isFLD)
      .pipe(
        finalize(() =>
          this.refresh(() => {
            this.busy = false;
            this.openingId = null;
            this.refreshEditCells();
          })
        )
      )
      .subscribe({
        next: subGroup => this.refresh(() => this.openDialog(groupId, subGroup)),
        error: (err: unknown) => {
          console.error("[LLD] GetLDSubGroupDetails failed:", apiErrorMessage(err), err);
          this.refresh(() => (this.actionError = `Couldn't load the ${this.itemLabel}: ${apiErrorMessage(err)}`));
        }
      });
  }

  deleteSubGroup(row: LldSubGroupRow): void {
    if (!this.hasPermission || this.busy) {
      return;
    }
    this.dialog
      .open<NxLldConfirmDialogComponent, LldConfirmDialogData, boolean>(NxLldConfirmDialogComponent, {
        data: {
          title: `Delete ${this.itemLabel.replace(/^./, c => c.toUpperCase())}`,
          message: `Delete ${row.subGroup.equipmentName ? `"${row.subGroup.equipmentName}"` : `this ${this.itemLabel}`} of "${row.group.name}"?`
        }
      })
      .afterClosed()
      .subscribe(confirmed => {
        if (confirmed) {
          this.refresh(() => (this.busy = true));
          this.lldService
            .deleteSeriesSubGroup(row.subGroup, this.token)
            .pipe(finalize(() => this.refresh(() => (this.busy = false))))
            .subscribe({
              next: () => this.reload(),
              error: (err: unknown) => console.error("[LLD] Delete sub-group failed:", apiErrorMessage(err), err)
            });
        }
      });
  }

  protected openDialog(groupId: number | null, subGroup?: LldSeriesSubGroup): void {
    if (!this.hasPermission || !this.groups.length) {
      return;
    }
    // An equipment is mapped once: the ones already in the view's other
    // sub-groups show disabled in the popup's Equipment list.
    const usedEquipmentIds = this.otherSubGroups(subGroup)
      .map(s => s.equipmentId)
      .filter((id): id is number => id != null);
    const ref = this.dialog.open<NxLldSeriesSubGroupDialogComponent, LldSeriesSubGroupDialogData, LldSeriesSubGroup>(
      NxLldSeriesSubGroupDialogComponent,
      {
        width: "480px",
        maxWidth: "95vw",
        data: { subGroup, groups: this.dialogGroups(), groupId, token: this.token, usedEquipmentIds }
      }
    );
    // An inline save (capacity / service role) changes what the table shows.
    const inlineSaves = ref.componentInstance.attributeSaved.subscribe(() => this.reload());
    ref.afterClosed().subscribe(saved => {
      inlineSaves.unsubscribe();
      if (saved) {
        this.reload();
      }
    });
  }

  // The groups without the tab-only sub-group lists.
  protected dialogGroups(): LldGroup[] {
    return this.groups.map(({ subGroups, seriesSubGroups, ...group }) => group);
  }

  // Every loaded sub-group of the view but the one being edited.
  protected otherSubGroups(editing?: LldSeriesSubGroup): LldSeriesSubGroup[] {
    return this.groups.reduce<LldSeriesSubGroup[]>((all, g) => all.concat(g.seriesSubGroups), []).filter(s => editing?.id == null || s.id !== editing.id);
  }

  private loadGroupTypes(): void {
    this.subscriptions.add(
      this.lldService.getGroupTypes(this.token).subscribe({
        next: options =>
          this.refresh(() => {
            this.typeOptions = options;
            this.updateRows();
            this.loadSeries();
          }),
        error: (err: unknown) => console.error("[LLD] GetLDGroupTypes failed:", apiErrorMessage(err), err)
      })
    );
  }

  // The series of every group type in the view (cached per type), for the
  // rows' series names. One type at a time (concatMap): the host's HTTP
  // service cancels a pending call when another starts with the same token,
  // so parallel GetLDSeries calls would cancel each other. A new run
  // replaces one still going.
  private loadSeries(): void {
    // The Future tab shows no status (an equipment yet to come).
    if (this.isFLD) {
      return;
    }
    const typeIds = new Set(this.groups.map(g => groupTypeId(g.type, this.typeOptions)).filter((id): id is number => id != null));
    this.seriesLoad.unsubscribe();
    this.seriesLoad = from([...typeIds])
      .pipe(
        concatMap(typeId =>
          this.lldService.getSeries(typeId, this.token).pipe(
            catchError((err: unknown) => {
              console.error("[LLD] GetLDSeries failed:", apiErrorMessage(err), err);
              return of<LldSeries[]>([]);
            })
          )
        )
      )
      .subscribe(series =>
        this.refresh(() => {
          series.forEach(s => this.seriesById.set(s.id, s));
          this.updateRows();
        })
      );
  }
  private seriesLoad = Subscription.EMPTY;

  // The groups, then each one's sub-groups — one call at a time (the
  // host's HTTP service cancels parallel calls with the same token). A
  // group whose call fails just shows none.
  private loadSubGroups(groups: LldGroupWithSubGroups[]): Observable<LldSubGroupsLoad> {
    const perGroup = from(groups.filter(g => g.id != null)).pipe(
      concatMap(group =>
        this.lldService.getSeriesSubGroups(group.id!, this.token, this.isFLD).pipe(
          catchError((err: unknown) => {
            console.error(`[LLD] GetLDSubGroupDetails (GID ${group.id}) failed:`, apiErrorMessage(err), err);
            return of<LldSeriesSubGroup[]>([]);
          }),
          map((subGroups): LldSubGroupsLoad => ({ kind: "subGroups", groupId: group.id!, subGroups }))
        )
      )
    );
    return concat(
      of<LldSubGroupsLoad>({ kind: "groups", groups: groups.map(g => ({ ...g, seriesSubGroups: [] })) }),
      perGroup,
      of<LldSubGroupsLoad>({ kind: "done" })
    );
  }

  // Rows fill in group by group; the series names load once all are in
  // (after, not alongside — see loadSeries()).
  private applyLoad(load: LldSubGroupsLoad): void {
    if (load.kind === "groups") {
      this.setGroups(load.groups);
    } else if (load.kind === "subGroups") {
      const group = this.groups.find(g => g.id === load.groupId);
      if (group) {
        group.seriesSubGroups = load.subGroups;
        this.updateRows();
      }
    } else {
      this.loadSeries();
    }
  }

  // Keeps the pick (All included) when it's still there, else All.
  private setGroups(groups: LldGroupWithSubGroups[]): void {
    this.groups = groups;
    if (this.selectedGroupId !== LLD_ALL_GROUPS && !groups.some(g => g.id === this.selectedGroupId)) {
      this.selectedGroupId = LLD_ALL_GROUPS;
    }
    this.updateRows();
  }

  // All: every group's sub-groups, group by group; else the picked group's.
  private updateRows(): void {
    const groups = this.selectedGroupId === LLD_ALL_GROUPS ? this.groups : this.groups.filter(g => g.id === this.selectedGroupId);
    // Every type's series met so far — the status shows as Available /
    // Unavailable in its colour (the names match across types).
    const allSeries = [...this.seriesById.values()];
    this.rows = groups.reduce<LldSubGroupRow[]>(
      (rows, group) =>
        rows.concat(
          group.seriesSubGroups.map(subGroup => ({
            subGroup,
            group,
            series: toStatusSeries(subGroup.status, allSeries)
          }))
        ),
      []
    );
    this.gridRows = this.rows.map(row => ({
      id: row.subGroup.id ?? null,
      groupName: row.group.name,
      typeName: this.typeName(row.group),
      equipmentName: row.subGroup.equipmentName,
      isPrimary: row.subGroup.isPrimary ?? null,
      serviceType: row.subGroup.serviceType,
      capacity: row.subGroup.capacity,
      series: row.series,
      isVisible: row.subGroup.isVisible !== false,
      startYear: row.subGroup.startYear ?? null,
      row
    }));
    // The grid goes with its last row (*ngIf) — a new one reports in again.
    if (!this.gridRows.length) {
      this.gridApi = null;
    }
  }

  protected reload(): void {
    this.groupsRequest$.next(this.viewId);
  }

  // The host can sit this inside an OnPush parent, or finish its HTTP calls
  // outside Angular's zone — either way an async result alone wouldn't
  // redraw. Every async update goes through here: back in the zone, marked
  // for check.
  protected refresh(update: () => void): void {
    this.zone.run(() => {
      update();
      this.cdr.markForCheck();
    });
  }
}
