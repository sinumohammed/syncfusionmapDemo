import { ICellRendererParams } from "ag-grid-community";

// STAND-IN for the host app's SharedCommonService.createEditableCell() —
// the Edit / Delete icon cell its grids use (icon "edit" | "delete").
// TODO(host): delete this file and import the host's SharedCommonService.
export class SharedCommonService {
  static createEditableCell(params: ICellRendererParams, isEditable: boolean, callback: (params: ICellRendererParams) => void, icon: string): HTMLElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `nx-lld-cell-action${icon === "delete" ? " nx-lld-cell-action--delete" : ""}`;
    button.title = icon === "delete" ? "Delete" : "Edit";
    button.setAttribute("aria-label", button.title);
    button.disabled = !isEditable;
    button.innerHTML =
      icon === "delete"
        ? '<svg viewBox="0 0 24 24"><path d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>'
        : '<svg viewBox="0 0 24 24"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>';
    button.addEventListener("click", event => {
      event.stopPropagation();
      callback(params);
    });
    return button;
  }
}
