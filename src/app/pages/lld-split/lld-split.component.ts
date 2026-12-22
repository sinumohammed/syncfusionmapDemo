import { Component } from "@angular/core";
import { dcTag } from "../../nx-lld/model/dc-tag.model";
import { LldSaveMessage, parseViewUnitSelection } from "../../nx-lld/model/nx-lld.model";
import { LldViewSelectConfig } from "../../nx-lld/nx-lld-view-select.component";

// "/lld-split" page — the LLD screen split into separate components, as the
// host will place them: the View dropdown inside a header, and the View /
// Groups / Sub-groups tabs below. Like the host, it turns the dropdown's
// pick into {"LDID":[id]} and passes that string to each tab. Plays the
// host's hierarchy like LldConfigComponent does.
@Component({
  selector: "app-lld-split",
  templateUrl: "./lld-split.component.html",
  styleUrls: ["./lld-split.component.scss"]
})
export class LldSplitComponent {
  // Toggle to see the dropdown without its Edit / Delete icons.
  viewSelectConfig: LldViewSelectConfig = { showToolbar: true, unit: "OIL,WATER,GROSS,GAS,STEAM,POLYMER", showUnitTypes: true };
  // TODO(host): the logged-in user's permission to add / edit / delete
  // views and groups. Passed to the tabs only — like the host, whose header
  // can't take it: the View dropdown there gets it through
  // NxLldService. Toggle to see the read-only screen.
  hasPermission = true;

  // The pick as each tab gets it: '{"LDID":[21]}', or null for none.
  viewSelection: string | null = null;

  // TODO(host): the picked unit type ("oil") — for the screens below, once
  // they use it.
  selectedUnit: string | null = null;

  // TODO(host): your shared toast service instead — e.g.
  //   this.toastService.show(message.message, message.status ? "success" : "error");
  toast: LldSaveMessage | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  onStatusMessage(message: LldSaveMessage): void {
    console.log("[LLD demo] status message:", message.message, message);
    this.toast = message;
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
    }
    this.toastTimer = setTimeout(() => (this.toast = null), 4000);
  }

  // The header's view + unit, in one event.
  onSelectionChange(value: string): void {
    // "21:oil" -> the view id and the unit.
    const { viewId, unit } = parseViewUnitSelection(value);
    this.viewSelection = viewId != null ? JSON.stringify({ LDID: [viewId] }) : null;
    this.selectedUnit = unit;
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
