import { Component } from "@angular/core";
import { LldSeriesSubGroup } from "./model/nx-lld.model";
import { LldFldDialogData, NxLldFldDialogComponent } from "./nx-lld-fld-dialog.component";
import { NxLldSubGroupsComponent } from "./nx-lld-subgroups.component";

// The Future tab: the view's future equipment (FLD) — the Sub-groups tab's
// list and loading (GetLDSubGroupDetails per group, one at a time) with
// IsFLD=true, its own columns (Capacity Type, Capacity, Start Year — no
// service role / status for an equipment yet to come) and its own popup
// (NxLldFldDialogComponent: the equipment name typed, not picked). Same
// inputs as <app-nx-lld-subgroups>:
//   <app-nx-lld-fld [viewSelection]='{"LDID":[21]}' [hasPermission]="can"></app-nx-lld-fld>
@Component({
  selector: "app-nx-lld-fld",
  templateUrl: "./nx-lld-fld.component.html",
  styleUrls: ["./nx-lld-tab.scss"]
})
export class NxLldFldComponent extends NxLldSubGroupsComponent {
  protected override readonly isFLD = true;
  protected override readonly itemLabel = "future equipment";

  // The view's other future equipment goes along: a name is used once per
  // equipment type.
  protected override openDialog(groupId: number | null, subGroup?: LldSeriesSubGroup): void {
    if (!this.hasPermission || !this.groups.length) {
      return;
    }
    this.dialog
      .open<NxLldFldDialogComponent, LldFldDialogData, LldSeriesSubGroup>(NxLldFldDialogComponent, {
        width: "440px",
        maxWidth: "95vw",
        data: { subGroup, groups: this.dialogGroups(), groupId, token: this.token, taken: this.otherSubGroups(subGroup) }
      })
      .afterClosed()
      .subscribe(saved => {
        if (saved) {
          this.reload();
        }
      });
  }
}
