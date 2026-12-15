import { Component, EventEmitter, forwardRef, Input, OnInit, Output } from "@angular/core";
import { AbstractControl, ControlValueAccessor, NG_VALIDATORS, NG_VALUE_ACCESSOR, ValidationErrors, Validator } from "@angular/forms";
import { FieldSettingsModel } from "@syncfusion/ej2-angular-dropdowns";

// STAND-IN for the host app's <nibras-dropdown-list> — same selector,
// inputs, outputs and ControlValueAccessor / Validator (its ejs-dropdownlist
// mode only; no config / DynamicComponentBaseGeneric / autocomplete), so
// the comments popup's template is the one the host runs.
// TODO(host): delete this file (and its declaration in
// nx-circular-chart.module.ts) and import the host module that declares
// NibrasDropdownListComponent instead.
@Component({
  selector: "nibras-dropdown-list",
  template: `
    <div class="nibras-dropdown-wrapper">
      <label class="dd-label" *ngIf="label">{{ label }}</label>
      <ejs-dropdownlist
        [attr.name]="name"
        [dataSource]="dataSource"
        [fields]="fields"
        [value]="value"
        [placeholder]="placeholder"
        [cssClass]="cssClass"
        [popupWidth]="popupWidth"
        [allowFiltering]="allowFiltering"
        [enabled]="enabled"
        (change)="onValueChange($event)"
        (blur)="handleBlur()"
      ></ejs-dropdownlist>
    </div>
  `,
  styles: [".dd-label { display: block; font-size: 12px; color: rgba(0, 0, 0, 0.6); margin-bottom: 2px; }"],
  providers: [
    { provide: NG_VALUE_ACCESSOR, useExisting: forwardRef(() => NibrasDropdownListComponent), multi: true },
    { provide: NG_VALIDATORS, useExisting: forwardRef(() => NibrasDropdownListComponent), multi: true }
  ]
})
export class NibrasDropdownListComponent implements OnInit, ControlValueAccessor, Validator {
  @Input() dataSource: any[] = [];
  @Input() valueField = "";
  @Input() textField = "";
  @Input() placeholder = "Select...";
  @Input() cssClass = "";
  @Input() required = false;
  @Input() allowFiltering = false;
  @Input() enabled = true;
  @Input() popupWidth = "100%";
  @Input() label = "";
  @Input() name = "";
  @Output() change = new EventEmitter<any>();
  @Output() selectionChange = new EventEmitter<any>();

  fields!: FieldSettingsModel;
  value: any;
  onChange = (_: any) => {};
  onTouched = () => {};

  ngOnInit(): void {
    this.fields = !this.valueField && !this.textField ? { text: "text", value: "value" } : { value: this.valueField, text: this.textField };
  }

  writeValue(obj: any): void {
    this.value = obj;
  }

  registerOnChange(fn: any): void {
    this.onChange = fn;
  }

  registerOnTouched(fn: any): void {
    this.onTouched = fn;
  }

  handleBlur(): void {
    this.onTouched();
  }

  validate(_control: AbstractControl): ValidationErrors | null {
    return this.required && (this.value === null || this.value === undefined || this.value === "") ? { required: true } : null;
  }

  onValueChange(event: any): void {
    if (!event?.isInteracted) return;
    this.value = event.value;
    this.onChange(this.value);
    this.change.emit(this.value);
    const selected = this.dataSource?.find(item => (this.valueField ? item[this.valueField] === event.value : item === event.value));
    if (selected !== undefined) {
      this.selectionChange.emit(selected);
    }
  }
}
