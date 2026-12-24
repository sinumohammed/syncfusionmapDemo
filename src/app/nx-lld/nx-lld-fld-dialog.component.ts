import { ChangeDetectorRef, Component, Inject, NgZone, OnDestroy } from "@angular/core";
import { AbstractControl, FormBuilder, FormGroup, ValidationErrors, Validators } from "@angular/forms";
import { MAT_DIALOG_DATA, MatDialogRef } from "@angular/material/dialog";
import { of, Subscription } from "rxjs";
import { catchError, finalize, map, switchMap } from "rxjs/operators";
import { elementTypeKey, equipmentNameKey, LldCapacityMap, LldGroup, LldGroupTypeOption, LldSeriesSubGroup } from "./model/nx-lld.model";
import { apiErrorMessage, NxLldService } from "./services/nx-lld.service";

export interface LldFldDialogData {
  // Absent -> Add; present -> Edit (same form, pre-filled, Group locked).
  subGroup?: LldSeriesSubGroup;
  // The view's groups — the Group dropdown.
  groups: LldGroup[];
  // Pre-selected group: the tab's pick (null under All).
  groupId: number | null;
  token: string;
  // The view's other future equipment, every group (the one being edited
  // left out) — a name is used once in the whole view.
  taken: LldSeriesSubGroup[];
}

// The Future tab's popup ("LD - Future Equipment"): an equipment yet to come,
// so its name is typed, not picked. Group, Equipment (unique among all the
// view's future equipment, any group), Capacity Type (GetEquipmentCapacityMap
// rows of the group's type — "PUMP" for a Pump group), Capacity, Start Year,
// Visible. Saved with SaveLDSubGroup as isFLD true, equipmentId 0.
// TODO(host): the save goes to the mock while USE_MOCK is on.
@Component({
  selector: "app-nx-lld-fld-dialog",
  templateUrl: "./nx-lld-fld-dialog.component.html",
  styleUrls: ["./nx-lld-dialog.scss"]
})
export class NxLldFldDialogComponent implements OnDestroy {
  form: FormGroup;
  typeOptions: LldGroupTypeOption[] = [];
  // Every type's Capacity Types, and the picked group's (a field, not a
  // getter: mat-select wants the same array between checks).
  private capacityMap: LldCapacityMap[] = [];
  capacityOptions: LldCapacityMap[] = [];
  listsLoading = false;
  listsError = "";
  saving = false;
  saveError = "";
  private readonly subscriptions = new Subscription();

  constructor(
    @Inject(MAT_DIALOG_DATA) public data: LldFldDialogData,
    private dialogRef: MatDialogRef<NxLldFldDialogComponent, LldSeriesSubGroup>,
    private fb: FormBuilder,
    private lldService: NxLldService,
    private cdr: ChangeDetectorRef,
    private zone: NgZone
  ) {
    const sub = data.subGroup;
    this.form = this.fb.group({
      groupId: [{ value: sub?.groupId ?? data.groupId ?? null, disabled: sub?.id != null }, Validators.required],
      equipmentName: [sub?.equipmentName ?? "", [Validators.required, Validators.maxLength(100), this.uniqueNameValidator]],
      capacityMapId: [sub?.capacityEquipmentMapId ?? null, Validators.required],
      capacity: [sub?.capacity ?? null, [Validators.required, Validators.min(0)]],
      startYear: [sub?.startYear ?? new Date().getFullYear(), [Validators.required, Validators.pattern(/^\d{4}$/), Validators.min(1900), Validators.max(2100)]],
      isVisible: [sub?.isVisible ?? true]
    });
    this.subscriptions.add(this.form.valueChanges.subscribe(() => (this.saveError = "")));
    // A new group: its type's Capacity Types.
    this.subscriptions.add(this.form.get("groupId")!.valueChanges.subscribe(() => this.updateCapacityOptions()));
    // One call after the other — the host's HTTP service cancels parallel
    // calls sharing a token. Group types are cached (the tab loaded them).
    this.listsLoading = true;
    this.subscriptions.add(
      this.lldService
        .getGroupTypes(data.token)
        .pipe(
          catchError(() => of<LldGroupTypeOption[]>([])),
          switchMap(types => this.lldService.getCapacityMap(data.token).pipe(map(capacityMap => ({ types, capacityMap })))),
          finalize(() => this.refresh(() => (this.listsLoading = false)))
        )
        .subscribe({
          next: ({ types, capacityMap }) =>
            this.refresh(() => {
              this.typeOptions = types;
              this.capacityMap = capacityMap;
              this.updateCapacityOptions();
            }),
          error: (err: unknown) => this.refresh(() => (this.listsError = apiErrorMessage(err)))
        })
    );
    this.form.get("equipmentName")!.updateValueAndValidity({ emitEvent: false });
  }

  get isEdit(): boolean {
    return this.data.subGroup?.id != null;
  }

  get group(): LldGroup | undefined {
    const id = this.form.get("groupId")!.value;
    return this.data.groups.find(g => g.id === id);
  }

  get equipmentTypeName(): string {
    const type = this.group?.type;
    if (type == null) {
      return "";
    }
    return this.typeOptions.find(o => o.value === Number(type))?.label ?? String(type);
  }

  save(): void {
    if (this.form.invalid || this.saving) {
      this.form.markAllAsTouched();
      return;
    }
    const value = this.form.getRawValue();
    const sub = this.data.subGroup;
    const payload: LldSeriesSubGroup = {
      id: sub?.id ?? null,
      groupId: value.groupId,
      // Not a real equipment yet.
      equipmentId: sub?.equipmentId ?? 0,
      equipmentName: String(value.equipmentName).trim(),
      capacityEquipmentMapId: value.capacityMapId,
      serviceType: this.capacityOptions.find(o => o.id === value.capacityMapId)?.capacityType ?? sub?.serviceType ?? null,
      capacity: Number(value.capacity),
      startYear: Number(value.startYear),
      isVisible: !!value.isVisible,
      isFLD: true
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

  // The group type's name matched to the map's ElementType ("Pump" ->
  // "PUMP", "FLOW_LINE"). A pick the new list doesn't have is cleared; a
  // list of one is picked for the user.
  // TODO(host): Tank and FILTER share ElementTypeId 5132, so a FILTER group
  // lists Tank's Capacity Types.
  private updateCapacityOptions(): void {
    const key = elementTypeKey(this.equipmentTypeName);
    this.capacityOptions = key ? this.capacityMap.filter(m => elementTypeKey(m.elementType) === key) : [];
    const control = this.form.get("capacityMapId")!;
    if (!this.capacityMap.length) {
      return;
    }
    if (!this.capacityOptions.some(o => o.id === control.value)) {
      control.setValue(this.capacityOptions.length === 1 ? this.capacityOptions[0].id : null);
    }
  }

  // The typed name against ALL the view's future equipment, in any group
  // (trimmed, case ignored) — an equipment is added once. The error names
  // the group that has it. Blank-but-spaces counts as empty.
  private readonly uniqueNameValidator = (control: AbstractControl): ValidationErrors | null => {
    const raw = control.value;
    const key = equipmentNameKey(raw);
    if (!key) {
      return raw ? { required: true } : null;
    }
    const match = this.data.taken.find(s => equipmentNameKey(s.equipmentName) === key);
    if (!match) {
      return null;
    }
    const group = this.data.groups.find(g => g.id === match.groupId)?.name;
    return { duplicate: { group: group || null } };
  };

  // Back in the zone and marked for check, so the result redraws even when
  // the host's HTTP finishes outside the zone.
  private refresh(update: () => void): void {
    this.zone.run(() => {
      update();
      this.cdr.markForCheck();
    });
  }

  ngOnDestroy(): void {
    this.subscriptions.unsubscribe();
  }
}
