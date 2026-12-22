import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from "@angular/core";
import { dcTag } from "../../nx-lld/model/dc-tag.model";
import { LldSaveMessage } from "../../nx-lld/model/nx-lld.model";
import { LldViewSelectConfig } from "../../nx-lld/nx-lld-view-select.component";

// Stands in for the host app's own header (its own module, LldHeaderModule,
// importing NxLldViewSelectModule): a title on the left, the LLD View
// dropdown on the right. Passes the dropdown's inputs in and its picked
// view + unit out (one selectionChange). OnPush like a typical host header, so the demo shows the
// dropdown still filling in on its own (see NxLldViewSelectComponent.refresh()).
@Component({
  selector: "app-lld-header",
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <header class="lld-header">
      <h2 class="lld-header-title">{{ title }}</h2>
      <app-nx-lld-view-select
        [hierarchyTags]="hierarchyTags"
        [config]="viewSelectConfig"
        (selectionChange)="selectionChange.emit($event)"
        (statusMessage)="statusMessage.emit($event)"
      ></app-nx-lld-view-select>
    </header>
  `,
  styles: [
    `
      .lld-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        padding: 10px 16px;
        border-bottom: 1px solid #e5e7eb;
        background: #fff;
      }
      .lld-header-title {
        margin: 0;
        font-size: 18px;
        font-weight: 600;
        color: #14213d;
      }
    `
  ]
})
export class LldHeaderComponent {
  @Input() title = "";
  @Input() hierarchyTags: dcTag[] | null = null;
  @Input() viewSelectConfig: LldViewSelectConfig = { showToolbar: true };
  @Output() readonly selectionChange = new EventEmitter<string>();
  // The dropdown's view save / delete answers, passed on for the toast.
  @Output() readonly statusMessage = new EventEmitter<LldSaveMessage>();
}
