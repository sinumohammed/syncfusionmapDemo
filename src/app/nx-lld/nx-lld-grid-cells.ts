import { LldSeries } from "./model/nx-lld.model";

// Cell renderers for the Sub-groups / Future tabs' <nibras-table> — each
// builds the cell's element (AG Grid takes an element or text from a
// cellRenderer function). Styled by .nx-lld-cell-* in nx-lld-tab.scss
// (through ::ng-deep: the grid's DOM isn't the component's template).

const EYE =
  "M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17a5 5 0 1 1 0-10 5 5 0 0 1 0 10zm0-8a3 3 0 1 0 0 6 3 3 0 0 0 0-6z";
const EYE_OFF =
  "M12 7a5 5 0 0 1 5 5c0 .65-.13 1.26-.36 1.83l2.92 2.92A11.8 11.8 0 0 0 23 12c-1.73-4.39-6-7.5-11-7.5-1.4 0-2.74.25-3.98.7l2.16 2.16C10.74 7.13 11.35 7 12 7zM2 4.27l2.28 2.28.46.46A11.8 11.8 0 0 0 1 12c1.73 4.39 6 7.5 11 7.5 1.55 0 3.03-.3 4.38-.84l.42.42L19.73 22 21 20.73 3.27 3 2 4.27zM7.53 9.8l1.55 1.55A2.82 2.82 0 0 0 9 12a3 3 0 0 0 3 3c.22 0 .44-.03.65-.08l1.55 1.55A5 5 0 0 1 7.53 9.8zm4.31-.78 3.15 3.15.02-.16a3 3 0 0 0-3-3l-.17.01z";

function span(className: string, text: string): HTMLElement {
  const el = document.createElement("span");
  el.className = className;
  el.textContent = text;
  return el;
}

// "—" in grey, for an empty value.
export function emptyCell(): HTMLElement {
  return span("nx-lld-cell-muted", "—");
}

// A grey pill: Equipment Type, Capacity Type.
export function chipCell(text: string | null | undefined): HTMLElement {
  return text ? span("nx-lld-cell-chip", text) : emptyCell();
}

// Service Role: Primary (blue) / Standby (amber); none -> "—".
export function roleCell(isPrimary: boolean | null | undefined): HTMLElement {
  if (isPrimary == null) {
    return emptyCell();
  }
  return span(`nx-lld-cell-role${isPrimary ? "" : " nx-lld-cell-role--standby"}`, isPrimary ? "Primary" : "Standby");
}

// Status as its series (Available / Unavailable), in the series' colour.
export function seriesCell(series: LldSeries | null | undefined): HTMLElement {
  if (!series) {
    return emptyCell();
  }
  const el = span("nx-lld-cell-series", series.name);
  el.style.setProperty("--nx-lld-series", series.color);
  return el;
}

// Visible: an eye (blue) / a crossed eye (grey), with a tooltip.
export function visibleCell(isVisible: boolean | null | undefined): HTMLElement {
  const hidden = isVisible === false;
  const el = document.createElement("span");
  el.className = `nx-lld-cell-visible${hidden ? " nx-lld-cell-visible--off" : ""}`;
  el.title = hidden ? "Hidden" : "Visible";
  el.setAttribute("role", "img");
  el.setAttribute("aria-label", el.title);
  el.innerHTML = `<svg viewBox="0 0 24 24"><path d="${hidden ? EYE_OFF : EYE}"/></svg>`;
  return el;
}

// In place of Edit while that row's details load.
export function spinnerCell(): HTMLElement {
  const el = span("nx-lld-cell-spinner", "");
  el.title = "Loading…";
  return el;
}

// A number with thousands separators; none -> "—".
export function formatNumber(value: unknown): string {
  return value == null || value === "" ? "—" : Number(value).toLocaleString();
}
