import { ValueFormatterParams } from "ag-grid-community";

// STAND-IN for the host app's ColumnConfig / ValueType (what <nibras-table>
// takes as [ColumnList]) — only the fields the LLD tabs use.
// TODO(host): delete this file and import the host's ColumnConfig / ValueType.
export enum ValueType {
  String = 0,
  Number = 1,
  DateTime = 2,
  Boolean = 3
}

export interface ColumnConfig {
  fieldName?: string;
  headerName?: string;
  colId?: string;
  dataType?: ValueType;
  width?: number;
  minWidth?: number;
  flex?: number;
  isSortable?: boolean;
  enableColumnFilter?: boolean;
  cellClass?: string;
  valueFormatter?: (params: ValueFormatterParams) => string;
  cellRenderer?: any;
}
