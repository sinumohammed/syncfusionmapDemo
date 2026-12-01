import { Component } from "@angular/core";
import { dcTag } from "../../nx-lld/model/dc-tag.model";
import { LldLdFilterConfig, LldLdSelection, LldPeriodType, parseViewUnitSelection } from "../../nx-lld/model/nx-lld.model";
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
  // TODO(host): each tab's own widget config — the period type is set there
  // when the tab is configured.
  dailyConfig: LldLdFilterConfig = { PeriodType: LldPeriodType.Daily };
  monthlyConfig: LldLdFilterConfig = { PeriodType: LldPeriodType.Monthly };

  // Read-only: no toolbar. `unit` only labels the Unit Type options.
  viewSelectConfig: LldViewSelectConfig = { showToolbar: false, unit: "OIL,WATER,GROSS,GAS,STEAM,POLYMER", showUnitTypes: true };

  // The pick as each tab gets it: '{"LDID":[21]}', or null for none.
  viewSelection: string | null = null;
  selectedUnit: string | null = null;

  // Each tab's last submit (after every filter call). Kept here, so a tab rebuilt on
  // switching back starts from it, and the trend below reads it.
  dailySelection: LldLdSelection | null = null;
  monthlySelection: LldLdSelection | null = null;

  // The header's view + unit, in one event. A new pick: the old submits no
  // longer apply — cleared until the filter's load for it emits.
  onSelectionChange(value: string): void {
    // "21:oil" -> the view id and the unit.
    const { viewId, unit } = parseViewUnitSelection(value);
    this.viewSelection = viewId != null ? JSON.stringify({ LDID: [viewId] }) : null;
    this.selectedUnit = unit;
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
