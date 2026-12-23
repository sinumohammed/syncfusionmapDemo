import { Component, EventEmitter, Input, Output } from "@angular/core";
import { ColDef, GridReadyEvent } from "ag-grid-community";
import { ColumnConfig } from "./column-config.model";

// STAND-IN for the host app's <nibras-table> (AG Grid inside) — same
// selector, inputs and ready event as the LLD tabs use them, so their
// templates are the host's.
// TODO(host): delete this file (and its declaration in nx-lld.module.ts)
// and import the host module that declares <nibras-table>.
@Component({
  selector: "nibras-table",
  template: `
    <ag-grid-angular
      class="ag-theme-alpine"
      style="width: 100%; height: 100%"
      [columnDefs]="colDefs"
      [defaultColDef]="defaultColDef"
      [rowData]="RowDataList"
      [rowHeight]="28"
      [headerHeight]="32"
      [suppressAnimationFrame]="true"
      [suppressCellFocus]="true"
      (gridReady)="onNibrasTableReady.emit($event)"
    ></ag-grid-angular>
  `,
  styles: [":host { display: block; }"]
})
export class NibrasTableComponent {
  @Input() set ColumnList(columns: ColumnConfig[] | null) {
    this.colDefs = (columns ?? []).map(toColDef);
  }
  @Input() RowDataList: any[] = [];
  @Input() defaultColDef: ColDef = {};
  // The host table's own title bar (not the column headers).
  @Input() showHeader = true;
  @Output() readonly onNibrasTableReady = new EventEmitter<GridReadyEvent>();

  colDefs: ColDef[] = [];
}

function toColDef(column: ColumnConfig): ColDef {
  return {
    field: column.fieldName,
    colId: column.colId,
    headerName: column.headerName ?? "",
    width: column.width,
    minWidth: column.minWidth,
    flex: column.flex,
    sortable: column.isSortable ?? true,
    filter: column.enableColumnFilter ?? false,
    cellClass: column.cellClass,
    valueFormatter: column.valueFormatter,
    cellRenderer: column.cellRenderer
  };
}
