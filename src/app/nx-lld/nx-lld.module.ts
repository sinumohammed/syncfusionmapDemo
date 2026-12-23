import { CommonModule } from "@angular/common";
import { HttpClientModule } from "@angular/common/http";
import { NgModule } from "@angular/core";
import { FormsModule, ReactiveFormsModule } from "@angular/forms";
import { MatButtonModule } from "@angular/material/button";
import { MatCheckboxModule } from "@angular/material/checkbox";
import { MatDialogModule } from "@angular/material/dialog";
import { MatExpansionModule } from "@angular/material/expansion";
import { MatFormFieldModule } from "@angular/material/form-field";
import { MatInputModule } from "@angular/material/input";
import { MatProgressBarModule } from "@angular/material/progress-bar";
import { MatRadioModule } from "@angular/material/radio";
import { MatSelectModule } from "@angular/material/select";
import { MatSlideToggleModule } from "@angular/material/slide-toggle";
import { MatTabsModule } from "@angular/material/tabs";
import { MatTooltipModule } from "@angular/material/tooltip";
import { AgGridModule } from "ag-grid-angular";
import { NxLldConfigComponent } from "./nx-lld-config.component";
import { NxLldConfirmDialogComponent } from "./nx-lld-confirm-dialog.component";
import { NxLldGroupDialogComponent } from "./nx-lld-group-dialog.component";
import { NxLldGroupsComponent } from "./nx-lld-groups.component";
import { NxLldFldComponent } from "./nx-lld-fld.component";
import { NxLldFldDialogComponent } from "./nx-lld-fld-dialog.component";
import { NxLldViewStationsComponent } from "./nx-lld-view-stations.component";
import { NxLldLdFilterComponent } from "./nx-lld-ld-filter.component";
import { NxLldRowActionsCellComponent } from "./nx-lld-row-actions-cell.component";
import { NxLldSeriesSubGroupDialogComponent } from "./nx-lld-series-subgroup-dialog.component";
import { NxLldSubGroupDialogComponent } from "./nx-lld-subgroup-dialog.component";
import { NxLldSubGroupsComponent } from "./nx-lld-subgroups.component";
import { NxLldViewDetailsComponent } from "./nx-lld-view-details.component";
import { NxLldViewDialogComponent } from "./nx-lld-view-dialog.component";
// TODO(host): the host's own <nibras-table> — import its module instead (see the stand-in).
import { NibrasTableComponent } from "./stand-ins/nibras-table.component";

// Self-contained like the other nx-* modules: import NxLldModule and drop
// <app-nx-lld-config></app-nx-lld-config> where the LLD screen should render.
// Or the split version: the View dropdown from NxLldViewSelectModule in the
// host's header, and <app-nx-lld-view-details> / <app-nx-lld-groups> /
// <app-nx-lld-subgroups> / <app-nx-lld-fld> (Future) (in tabs), each given the pick as
// [viewSelection]='{"LDID":[id]}'.
// The LLD viewer: <app-nx-lld-ld-filter> in its Daily / Monthly LD tabs,
// given the same [viewSelection] plus [unit] and [periodType].
// Needs BrowserAnimationsModule at the root for its Material dialogs, and
// AG Grid's ag-grid.css + ag-theme-alpine.css in the global styles (the
// Groups tab's grid).
@NgModule({
  declarations: [
    NxLldConfigComponent,
    NxLldConfirmDialogComponent,
    NxLldViewDialogComponent,
    NxLldGroupDialogComponent,
    NxLldSubGroupDialogComponent,
    NxLldSeriesSubGroupDialogComponent,
    NxLldViewDetailsComponent,
    NxLldGroupsComponent,
    NxLldRowActionsCellComponent,
    NxLldSubGroupsComponent,
    NxLldFldComponent,
    NxLldFldDialogComponent,
    NxLldLdFilterComponent,
    NxLldViewStationsComponent,
    NibrasTableComponent
  ],
  imports: [
    CommonModule,
    HttpClientModule,
    FormsModule,
    ReactiveFormsModule,
    MatButtonModule,
    MatCheckboxModule,
    MatDialogModule,
    MatExpansionModule,
    MatFormFieldModule,
    MatInputModule,
    MatProgressBarModule,
    MatRadioModule,
    MatSelectModule,
    MatSlideToggleModule,
    MatTabsModule,
    MatTooltipModule,
    AgGridModule
  ],
  // MatTabsModule too, for the host page that puts the Groups / Sub-groups
  // components in tabs.
  exports: [
    NxLldConfigComponent,
    NxLldViewDetailsComponent,
    NxLldGroupsComponent,
    NxLldSubGroupsComponent,
    NxLldFldComponent,
    NxLldLdFilterComponent,
    NxLldViewStationsComponent,
    MatTabsModule
  ]
})
export class NxLldModule {}
