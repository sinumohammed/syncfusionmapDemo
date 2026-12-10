import { Injectable } from "@angular/core";
import { dcTag } from "../model/dc-tag.model";
import { LldSmartAttribute } from "../model/nx-lld.model";
import { NxLldService } from "./nx-lld.service";

// STAND-IN for the host app's DataStoreService — only the one method the
// sub-group popup's inline saves call, with the host's signature.
// TODO(host): delete this file and import the host's DataStoreService in
// nx-lld-series-subgroup-dialog.component.ts instead.
@Injectable({ providedIn: "root" })
export class DataStoreService {
  constructor(private lldService: NxLldService) {}

  saveSmartAttributes(smartAttributes: any[], dataKeys: any[], tags: dcTag[], callback: (...args: any[]) => void): void {
    console.log("[LLD] (stand-in) saveSmartAttributes", { smartAttributes, dataKeys, tags });
    setTimeout(() => {
      this.lldService.mockApplySmartAttributes(smartAttributes as LldSmartAttribute[]);
      callback();
    }, 400);
  }
}
