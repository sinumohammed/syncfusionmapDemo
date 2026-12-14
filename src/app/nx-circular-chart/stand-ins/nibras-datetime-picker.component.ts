import { Component, EventEmitter, forwardRef, Input, Output } from "@angular/core";
import { AbstractControl, ControlValueAccessor, NG_VALIDATORS, NG_VALUE_ACCESSOR, ValidationErrors, Validator } from "@angular/forms";

// STAND-IN for the host app's <nibras-datetime-picker> (owl date-time
// picker, @danielmoncada/angular-datetime-picker) — same selector, inputs,
// output and ControlValueAccessor / Validator, so the comments popup's
// template is the one the host runs. Only here so this demo builds without
// the owl package; it's a plain mat-datepicker (date only, pickerType is
// ignored).
// TODO(host): delete this file (and its declaration in
// nx-circular-chart.module.ts) and import the host module that declares
// NibrasDatetimePickerComponent instead.
@Component({
  selector: "nibras-datetime-picker",
  template: `
    <mat-form-field class="nibras-datetime-picker-stand-in">
      <input
        matInput
        [name]="name"
        [placeholder]="placeholder"
        [disabled]="disabled"
        [matDatepicker]="pickerRef"
        [value]="model"
        [min]="minDate"
        [max]="maxDate"
        (dateChange)="onModelChange($event.value)"
        (blur)="onTouched()"
      />
      <mat-datepicker-toggle matSuffix [for]="pickerRef"></mat-datepicker-toggle>
      <mat-datepicker #pickerRef></mat-datepicker>
    </mat-form-field>
  `,
  styles: [".nibras-datetime-picker-stand-in { width: 100%; }"],
  providers: [
    { provide: NG_VALUE_ACCESSOR, useExisting: forwardRef(() => NibrasDatetimePickerComponent), multi: true },
    { provide: NG_VALIDATORS, useExisting: forwardRef(() => NibrasDatetimePickerComponent), multi: true }
  ]
})
export class NibrasDatetimePickerComponent implements ControlValueAccessor, Validator {
  @Input() name = "datePicker";
  @Input() placeholder = "Pick Date";
  @Input() disabled = false;
  @Input() pickerType: "both" | "timer" | "calendar" = "both";
  @Input() required = false;
  @Input() model: any | null = null;
  @Input() minDate: Date | null = null;
  @Input() maxDate: Date | null = null;
  @Output() modelChange = new EventEmitter<any>();

  onChange = (_: any) => {};
  onTouched = () => {};

  onModelChange(ev: any): void {
    this.model = ev;
    this.onChange(ev);
    this.onTouched();
    this.modelChange.emit(ev);
  }

  writeValue(value: any): void {
    this.model = value;
  }

  registerOnChange(fn: any): void {
    this.onChange = fn;
  }

  registerOnTouched(fn: any): void {
    this.onTouched = fn;
  }

  setDisabledState(isDisabled: boolean): void {
    this.disabled = isDisabled;
  }

  validate(_control: AbstractControl): ValidationErrors | null {
    return this.required && !this.model ? { required: true } : null;
  }
}
