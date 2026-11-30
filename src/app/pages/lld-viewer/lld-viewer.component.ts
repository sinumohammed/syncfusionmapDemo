import { Component } from "@angular/core";
import { dcTag } from "../../nx-lld/model/dc-tag.model";
import { LldLdSelection, LldPeriodType, LldView } from "../../nx-lld/model/nx-lld.model";
import { LldViewSelectConfig } from "../../nx-lld/nx-lld-view-select.component";

// "/lld-viewer" page — shows a view configured on /lld-split, read-only:
// the same header (View + Unit Type, no New / Edit / Delete), then Daily /
// Monthly / Future / Live LD tabs. Daily and Monthly share one filter bar
// (app-nx-lld-ld-filter); what it submits is kept here per tab and handed
// to the screens below it (the trend, still to come).
@Component({
  selector: "app-lld-viewer",
  templateUrl: "./lld-viewer.component.html",
  styleUrls: ["./lld-viewer.component.scss"]
})
export class LldViewerComponent {
  readonly PeriodType = LldPeriodType;

  // Read-only: no toolbar. `unit` only labels the Unit Type options.
  viewSelectConfig: LldViewSelectConfig = { showToolbar: false, unit: "OIL,WATER,GROSS,GAS,STEAM,POLYMER", showUnitTypes: true };

  // The pick as each tab gets it: '{"LDID":[21]}', or null for none.
  viewSelection: string | null = null;
  selectedUnit: string | null = null;

  // Each tab's last submit (after every filter call). Kept here, so a tab rebuilt on
  // switching back starts from it, and the trend below reads it.
  dailySelection: LldLdSelection | null = null;
  monthlySelection: LldLdSelection | null = null;

  // A new view or unit: the old submits no longer apply — cleared until the
  // filter's load for the new pick emits.
  onViewChange(view: LldView | null): void {
    this.viewSelection = view?.id != null ? JSON.stringify({ LDID: [view.id] }) : null;
    this.clearSelections();
  }

  onUnitChange(unit: string | null): void {
    this.selectedUnit = unit;
    this.clearSelections();
  }

  private clearSelections(): void {
    this.dailySelection = null;
    this.monthlySelection = null;
  }

  // TODO(host): bind the host's own hierarchy selection instead. This is the
  // sample request captured from the host (FAHUD).
  hierarchyTags: dcTag[] = [
    {
      TagID: 4251,
      TagName: "FAHUD",
      ElementTypeID: 6505,
      SourceObjectID: 1062841,
      ObjectID: 1062841,
      IsLazyLoading: false,
      IsShallowsearch: false,
      isSelected: false,
      dataStoreOptions: { getLastest: false, storeInClient: true },
      isRemovable: false,
      CategoryID: 1631,
      SourceClassID: 28,
      IsWildCard: false,
      IsDeleted: false,
      isDisabled: false,
      borderColor: ""
    }
  ];
}
