import { ChangeDetectorRef, Component, EventEmitter, Inject, NgZone, OnDestroy } from "@angular/core";
import { FormBuilder, FormGroup, Validators } from "@angular/forms";
import { MAT_DIALOG_DATA, MatDialogRef } from "@angular/material/dialog";
import { combineLatest, Observable, of, Subject, Subscription } from "rxjs";
import { catchError, finalize, map, switchMap } from "rxjs/operators";
import {
  groupTypeId,
  LldEquipment,
  LldEquipmentAttribute,
  LldEquipmentDetails,
  LldGroup,
  LldGroupTypeOption,
  LldSeries,
  LldAttributeSave,
  LldSeriesSubGroup,
  toSmartAttribute,
  toStatusSeries
} from "./model/nx-lld.model";
import { apiErrorMessage, NxLldService } from "./services/nx-lld.service";
import { DataStoreService } from "./services/data-store.service";
import { dcTag } from "./model/dc-tag.model";

export interface LldSeriesSubGroupDialogData {
  // Absent -> Add; present -> Edit (same form, pre-filled, Group locked).
  subGroup?: LldSeriesSubGroup;
  // The view's groups — the Group Name dropdown.
  groups: LldGroup[];
  // Pre-selected group: the tab's pick (null under All).
  groupId: number | null;
  token: string;
  // Equipment already in another sub-group of the view — disabled in the
  // Equipment list (an equipment is mapped once).
  usedEquipmentIds?: number[];
}

// What a group brings once picked: its equipment (GetEquipmentByGroupId)
// and its type's series (GetLDSeries).
interface LldGroupLists {
  equipments: LldEquipment[];
  series: LldSeries[];
  error: string;
}

// A details fetch's answer — `fill` is false for Edit's first load, which
// keeps the saved service pick.
interface LldDetailsResult {
  details: LldEquipmentDetails | null;
  fill: boolean;
  error: string;
}

// UC-06 "LD - Sub-group Configuration": Group Name (pre-selected from the
// tab; its Equipment Type as the hint), Equipment, then — once an equipment is picked —
// what GetEquipmentDetails reports for it (see LldEquipmentDetails):
// - Service Role: Primary / Standby, saved on its own (inline save,
//   IsPrimary through the role row's Element / Attribute path).
// - Capacity: Capacity Type = the rows with a ServiceType (GROSS, GAS …);
//   the pick shows its capacity, saved on its own through THAT row's paths.
// - Status: read-only, shown as its series (Available / Unavailable, in
//   the series' colour). The series is set elsewhere, not picked here.
// The final Save (SaveLDSubGroup) sends group, equipment and the picked
// Capacity Type's row (capacityEquipmentMapId) with its capacity; Edit
// picks that row again. (The view's stations are at the tab header.)
// TODO(host): the sub-group save goes to the mock while USE_MOCK is on.
@Component({
  selector: "app-nx-lld-series-subgroup-dialog",
  templateUrl: "./nx-lld-series-subgroup-dialog.component.html",
  styleUrls: ["./nx-lld-dialog.scss"]
})
export class NxLldSeriesSubGroupDialogComponent implements OnDestroy {
  form: FormGroup;
  typeOptions: LldGroupTypeOption[] = [];
  equipments: LldEquipment[] = [];
  series: LldSeries[] = [];
  listsLoading = false;
  listsError = "";
  details: LldEquipmentDetails | null = null;
  detailsLoading = false;
  detailsError = "";
  // An inline save running (capacity / role), and its failure.
  inlineSaving: "capacity" | "role" | null = null;
  inlineError = "";
  // Ends a save whose callback never comes (see runInlineSave()).
  private inlineTimer: ReturnType<typeof setTimeout> | null = null;
  saving = false;
  saveError = "";
  // An inline save went through — the tab reloads its table (the values
  // are saved already, whether or not the popup's Save follows).
  readonly attributeSaved = new EventEmitter<void>();
  private readonly usedEquipmentIds: Set<number>;
  private readonly groupChange$ = new Subject<number | null>();
  private readonly equipmentChange$ = new Subject<{ equipmentId: number | null; fill: boolean }>();
  private readonly subscriptions = new Subscription();

  constructor(
    @Inject(MAT_DIALOG_DATA) public data: LldSeriesSubGroupDialogData,
    private dialogRef: MatDialogRef<NxLldSeriesSubGroupDialogComponent, LldSeriesSubGroup>,
    private fb: FormBuilder,
    private lldService: NxLldService,
    private dataStoreService: DataStoreService,
    private cdr: ChangeDetectorRef,
    private zone: NgZone
  ) {
    const sub = data.subGroup;
    this.usedEquipmentIds = new Set((data.usedEquipmentIds ?? []).filter(id => id !== sub?.equipmentId));
    this.form = this.fb.group({
      groupId: [{ value: sub?.groupId ?? data.groupId ?? null, disabled: sub?.id != null }, Validators.required],
      equipmentId: [sub?.equipmentId ?? null, Validators.required],
      isPrimary: [null],
      // The Capacity Type: its row's CapacityEquipmentMapId.
      capacityMapId: [sub?.capacityEquipmentMapId ?? null],
      capacity: [null],
      isVisible: [sub?.isVisible ?? true]
    });
    this.subscriptions.add(this.form.valueChanges.subscribe(() => (this.saveError = "")));
    // A new group: its equipment and series replace the old picks.
    this.subscriptions.add(
      this.form.get("groupId")!.valueChanges.subscribe(id => {
        this.form.patchValue({ equipmentId: null }, { emitEvent: false });
        this.clearDetailFields();
        this.equipmentChange$.next({ equipmentId: null, fill: true });
        this.groupChange$.next(id);
      })
    );
    // A new equipment: its details fill Capacity and Series.
    this.subscriptions.add(
      this.form.get("equipmentId")!.valueChanges.subscribe(equipmentId => {
        // Blank, not the last equipment's values, if its details fail.
        this.clearDetailFields();
        this.equipmentChange$.next({ equipmentId, fill: true });
      })
    );
    // A new service: its capacity in the box.
    this.subscriptions.add(
      this.form.get("capacityMapId")!.valueChanges.subscribe(() =>
        this.form.patchValue({ capacity: this.service?.capacity ?? null }, { emitEvent: false })
      )
    );
    // switchMap: the latest pick wins over a still-loading one.
    this.subscriptions.add(
      combineLatest([this.lldService.getGroupTypes(data.token).pipe(catchError(() => of<LldGroupTypeOption[]>([]))), this.groupChange$])
        .pipe(switchMap(([types, groupId]) => this.loadLists(types, groupId)))
        .subscribe(lists =>
          this.refresh(() => {
            this.equipments = lists.equipments;
            this.series = lists.series;
            this.listsError = lists.error;
          })
        )
    );
    this.subscriptions.add(
      this.equipmentChange$
        .pipe(switchMap(change => this.loadDetails(change.equipmentId, change.fill)))
        .subscribe(result => this.refresh(() => this.applyDetails(result)))
    );
    this.groupChange$.next(this.form.get("groupId")!.value);
    // Edit: the saved equipment's telemetry / paths, the saved values kept.
    this.equipmentChange$.next({ equipmentId: sub?.equipmentId ?? null, fill: false });
  }

  get isEdit(): boolean {
    return this.data.subGroup?.id != null;
  }

  get group(): LldGroup | undefined {
    const id = this.form.get("groupId")!.value;
    return this.data.groups.find(g => g.id === id);
  }

  // Already in another sub-group — can't be picked again.
  isEquipmentUsed(id: number): boolean {
    return this.usedEquipmentIds.has(id);
  }

  get hasEquipment(): boolean {
    return this.form.get("equipmentId")!.value != null;
  }

  get equipmentTypeName(): string {
    const type = this.group?.type;
    if (type == null) {
      return "";
    }
    return this.typeOptions.find(o => o.value === Number(type))?.label ?? String(type);
  }

  // The picked Capacity Type's row (its capacity and paths).
  get service(): LldEquipmentAttribute | null {
    const mapId = this.form.get("capacityMapId")!.value;
    return this.details?.services.find(s => s.mapId === mapId) ?? null;
  }

  get roleChanged(): boolean {
    const role = this.details?.serviceRole;
    return !!role && this.form.get("isPrimary")!.value != null && this.form.get("isPrimary")!.value !== role.isPrimary;
  }

  // The Status row's reading, else the picked service's.
  get status(): boolean | null {
    return this.details?.status?.status ?? this.service?.status ?? null;
  }

  // The status as its series (Available / Unavailable).
  get statusSeries(): LldSeries | null {
    return toStatusSeries(this.status, this.series);
  }

  // Typed but not saved with the inline save yet.
  get capacityChanged(): boolean {
    return !!this.service && this.toNumber(this.form.get("capacity")!.value) !== this.service.capacity;
  }

  // Inline save: the picked service's capacity through ITS paths.
  saveCapacity(): void {
    const service = this.service;
    const value = this.toNumber(this.form.get("capacity")!.value);
    if (value == null || isNaN(value) || value < 0) {
      this.inlineError = "Capacity must be 0 or more.";
      return;
    }
    if (service && this.capacityChanged) {
      const save = this.attributeSave(service, value);
      if (save) {
        // Every Capacity Type reading the same attribute shows the new value.
        const attributeId = service.dataKey?.AttributeID;
        this.runInlineSave("capacity", save, () =>
          this.details?.services.filter(s => s === service || s.dataKey?.AttributeID === attributeId).forEach(s => (s.capacity = value))
        );
      }
    }
  }

  // Inline save: Primary (true) / Standby (false) through the role row's paths.
  saveServiceRole(): void {
    const role = this.details?.serviceRole;
    const value = this.form.get("isPrimary")!.value as boolean | null;
    if (role && value != null && this.roleChanged) {
      const save = this.attributeSave(role, value);
      if (save) {
        this.runInlineSave("role", save, () => (role.isPrimary = value));
      }
    }
  }

  save(): void {
    if (this.form.invalid || this.saving) {
      this.form.markAllAsTouched();
      return;
    }
    const value = this.form.getRawValue();
    const sub = this.data.subGroup;
    if (this.isEquipmentUsed(value.equipmentId)) {
      this.saveError = "This equipment is already mapped in another sub-group.";
      return;
    }
    const payload: LldSeriesSubGroup = {
      id: this.data.subGroup?.id ?? null,
      groupId: value.groupId,
      equipmentId: value.equipmentId,
      equipmentName: this.equipments.find(e => e.id === value.equipmentId)?.name ?? this.data.subGroup?.equipmentName ?? "",
      capacityEquipmentMapId: this.service?.mapId ?? null,
      serviceType: this.service?.serviceType ?? null,
      // What's saved for it (the inline save), not a typed value.
      capacity: this.service?.capacity ?? null,
      isVisible: !!value.isVisible,
      // Kept as loaded on Edit; a new one: no start year, not FLD.
      startYear: sub?.startYear ?? null,
      isFLD: sub?.isFLD ?? false,
      // Not sent (SaveLDSubGroup doesn't take them) — the row shows them
      // until the list reloads.
      isPrimary: this.details?.serviceRole?.isPrimary ?? sub?.isPrimary ?? null,
      status: this.status ?? sub?.status ?? null
    };
    this.saving = true;
    this.saveError = "";
    this.dialogRef.disableClose = true;
    this.lldService
      .saveSeriesSubGroup(payload, this.data.token)
      .pipe(
        finalize(() =>
          this.refresh(() => {
            this.saving = false;
            this.dialogRef.disableClose = false;
          })
        )
      )
      .subscribe({
        next: saved => this.refresh(() => this.dialogRef.close(saved)),
        error: err => this.refresh(() => (this.saveError = apiErrorMessage(err)))
      });
  }

  // The picked group's equipment and its type's series, together.
  private loadLists(types: LldGroupTypeOption[], groupId: number | null): Observable<LldGroupLists> {
    this.typeOptions = types;
    const group = this.data.groups.find(g => g.id === groupId);
    if (!group) {
      return of({ equipments: [], series: [], error: "" });
    }
    const typeId = groupTypeId(group.type, types);
    this.refresh(() => (this.listsLoading = true));
    return combineLatest([
      this.lldService.getEquipments(group.id!, this.data.token),
      typeId == null ? of<LldSeries[]>([]) : this.lldService.getSeries(typeId, this.data.token)
    ]).pipe(
      map(([equipments, series]): LldGroupLists => ({ equipments, series, error: "" })),
      catchError((err: unknown) => of<LldGroupLists>({ equipments: [], series: [], error: apiErrorMessage(err) })),
      finalize(() => this.refresh(() => (this.listsLoading = false)))
    );
  }

  private loadDetails(equipmentId: number | null, fill: boolean): Observable<LldDetailsResult> {
    if (equipmentId == null) {
      return of({ details: null, fill, error: "" });
    }
    this.refresh(() => (this.detailsLoading = true));
    return this.lldService.getEquipmentDetails(equipmentId, this.data.token).pipe(
      map((details): LldDetailsResult => ({ details, fill, error: "" })),
      catchError((err: unknown) => of<LldDetailsResult>({ details: null, fill, error: apiErrorMessage(err) })),
      finalize(() => this.refresh(() => (this.detailsLoading = false)))
    );
  }

  // A picked equipment's details: its role and Capacity Types. Edit's first
  // load keeps the saved Capacity Type (when the equipment still has it),
  // else the first.
  private applyDetails(result: LldDetailsResult): void {
    this.details = result.details;
    this.detailsError = result.error;
    const d = result.details;
    if (!d) {
      return;
    }
    const sub = this.data.subGroup;
    const saved = result.fill ? null : d.services.find(s => s.mapId === sub?.capacityEquipmentMapId) ?? d.services.find(s => s.serviceType === sub?.serviceType);
    const capacityMapId = (saved ?? d.services[0])?.mapId ?? null;
    this.form.patchValue({ isPrimary: d.serviceRole?.isPrimary ?? null, capacityMapId }, { emitEvent: false });
    this.form.patchValue({ capacity: this.service?.capacity ?? null }, { emitEvent: false });
  }

  // Role / service / capacity back to empty — a new equipment's details
  // fill them in again.
  private clearDetailFields(): void {
    this.details = null;
    this.detailsError = "";
    this.inlineError = "";
    this.form.patchValue({ isPrimary: null, capacityMapId: null, capacity: null }, { emitEvent: false });
  }

  // The row's DataKey and its smart attribute with the new value — null
  // (and a message) when the API sent the row without a DataKey.
  private attributeSave(row: LldEquipmentAttribute, value: number | boolean): LldAttributeSave | null {
    if (!row.dataKey) {
      this.inlineError = "Can't save: the equipment's details have no DataKey for this value.";
      return null;
    }
    return { DataKeys: [row.dataKey], SmartAttributes: [toSmartAttribute(row.dataKey, value)] };
  }

  // One inline save at a time, through the host's
  // DataStoreService.saveSmartAttributes(); its callback ends it: a failure
  // it reports shows as the error, else the row takes the value and the tab
  // reloads its table (attributeSaved). Whatever happens the saves unlock —
  // a failed save whose callback never came left inlineSaving set, so every
  // save button (and Save Sub-group) stayed disabled; now a timeout ends it.
  private runInlineSave(kind: "capacity" | "role", save: LldAttributeSave, onSaved: () => void): void {
    if (this.inlineSaving) {
      return;
    }
    this.inlineSaving = kind;
    this.inlineError = "";
    console.log(`[LLD] Save ${kind} — DataKeys`, save.DataKeys);
    console.log(`[LLD] Save ${kind} — SmartAttributes`, save.SmartAttributes);
    let done = false;
    const finish = (error: string | null) => {
      if (done) {
        return;
      }
      done = true;
      this.clearInlineTimer();
      this.refresh(() => {
        this.inlineSaving = null;
        if (error) {
          this.inlineError = error;
        } else {
          onSaved();
        }
      });
      if (!error) {
        this.attributeSaved.emit();
      }
    };
    this.inlineTimer = setTimeout(
      () => finish(`No answer from the ${kind === "role" ? "service role" : "capacity"} save — check it and try again.`),
      INLINE_SAVE_TIMEOUT_MS
    );
    try {
      this.dataStoreService.saveSmartAttributes(save.SmartAttributes as any[], save.DataKeys as any[], this.tagsOf(save), (...result: any[]) => {
        console.log(`[LLD] Save ${kind} — callback`, ...result);
        finish(callbackError(result[0]));
      });
    } catch (err) {
      console.error(`[LLD] Save ${kind} failed:`, err);
      finish(apiErrorMessage(err));
    }
  }

  private clearInlineTimer(): void {
    if (this.inlineTimer) {
      clearTimeout(this.inlineTimer);
      this.inlineTimer = null;
    }
  }

  // saveSmartAttributes()' tags: the saved value's root element (the
  // equipment) as the host's tag — ObjectID = its RootElementVersionID.
  // TODO(host): confirm what your other saveSmartAttributes() callers pass.
  private tagsOf(save: LldAttributeSave): dcTag[] {
    const key = save.DataKeys[0];
    return key ? [new dcTag(undefined, key.RootElementName, key.ElementTypeID, key.RootElementVersionID, key.RootElementVersionID)] : [];
  }

  private toNumber(value: unknown): number | null {
    return value === null || value === undefined || value === "" ? null : Number(value);
  }

  // Back in the zone and marked for check, so the result redraws even when
  // the host's HTTP finishes outside the zone.
  private refresh(update: () => void): void {
    this.zone.run(() => {
      update();
      this.cdr.markForCheck();
    });
  }

  ngOnDestroy(): void {
    this.clearInlineTimer();
    this.subscriptions.unsubscribe();
  }
}

// How long an inline save may go without its callback before the popup
// gives up waiting (and unlocks the saves).
const INLINE_SAVE_TIMEOUT_MS = 30000;

// saveSmartAttributes()' callback argument -> its failure message, or null
// for a success. A failure: an Error / HTTP error, or the API's envelope
// with Status / IsValid false. Anything else (nothing, true, a success
// envelope) is a success.
function callbackError(result: any): string | null {
  if (result == null || result === true) {
    return null;
  }
  if (result === false) {
    return "The save failed.";
  }
  if (result instanceof Error || result?.error !== undefined || (typeof result?.status === "number" && result.status >= 400)) {
    return apiErrorMessage(result);
  }
  if (result?.Status === false || result?.IsValid === false) {
    return result.ErrorMessage || result.StatusMessage || "The save failed.";
  }
  return null;
}
