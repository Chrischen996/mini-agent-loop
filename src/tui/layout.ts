import { TUI_BRAND_HEADER_HEIGHT } from "./brand.ts";
import { STATUS_BAR_ROWS } from "./status-line.ts";

type ChromeRowsOptions = {
  hasHeader?: boolean;
  headerRows?: number;
  inputRows?: number;
  statusRows?: number;
  hasInputBorder?: boolean;
  hasPendingImages?: boolean;
  todoRows?: number;
  extraFooterRows?: number;
  permissionRows?: number;
  planApprovalRows?: number;
  updateRows?: number;
};

function fixedChromeRows(options: ChromeRowsOptions): number {
  return (options.hasHeader === false ? 0 : options.headerRows ?? TUI_BRAND_HEADER_HEIGHT) +
    (options.inputRows ?? 1) +
    (options.hasInputBorder ? 2 : 0) +
    (options.statusRows ?? STATUS_BAR_ROWS) +
    (options.hasPendingImages ? 1 : 0) +
    (options.todoRows ?? 0) +
    (options.extraFooterRows ?? 0) +
    (options.permissionRows ?? 0) +
    (options.planApprovalRows ?? 0) +
    (options.updateRows ?? 0);
}

/**
 * Keep Ink's dynamic output below the terminal height. Ink clears the whole
 * terminal when the rendered output reaches the last row, which is visible as
 * a flash during streamed reasoning updates.
 */
export function getTuiViewportHeight(termRows: number | undefined): number {
  return Math.max(1, (termRows ?? 24) - 1);
}

/**
 * Estimate rows available for the scrollable message feed after chrome.
 * Welcome header (compact or expanded), the wrapped prompt and status bar, plus optional image strip
 * / permission panel / plan approval bar.
 */
export function getMessageFeedHeight(options: {
  termRows: number | undefined;
  /** Whether the welcome identity is mounted. */
  hasHeader?: boolean;
  headerRows?: number;
  inputRows?: number;
  statusRows?: number;
  hasPendingImages?: boolean;
  todoRows?: number;
  pickerRows?: number;
  extraFooterRows?: number;
  /** Rows reserved for the pending tool-permission confirmation card. */
  permissionRows?: number;
  /** Rows reserved for the plan approval bar during plan review. */
  planApprovalRows?: number;
  /** Rows reserved for the upgrade notice while it is on screen. */
  updateRows?: number;
  /** Whether the input is wrapped in a two-row border. */
  hasInputBorder?: boolean;
}): number {
  const viewport = getTuiViewportHeight(options.termRows);
  const chrome = fixedChromeRows(options) + (options.pickerRows ?? 0);
  return Math.max(3, viewport - chrome);
}

export function getPickerLayout(options: {
  termRows: number | undefined;
  hasHeader?: boolean;
  headerRows?: number;
  inputRows?: number;
  statusRows?: number;
  requestedItems: number;
  hasPendingImages?: boolean;
  todoRows?: number;
  extraFooterRows?: number;
  extraRows?: number;
  permissionRows?: number;
  planApprovalRows?: number;
  updateRows?: number;
  /** Whether the input is wrapped in a two-row border. */
  hasInputBorder?: boolean;
}): { itemRows: number; totalRows: number } {
  const viewport = getTuiViewportHeight(options.termRows);
  const fixedChrome = fixedChromeRows(options);
  const extraRows = options.extraRows ?? 2;
  const maxTotal = Math.max(0, viewport - fixedChrome - 3);
  const itemRows = Math.max(0, Math.min(options.requestedItems, maxTotal - extraRows));
  return { itemRows, totalRows: itemRows > 0 ? itemRows + extraRows : 0 };
}
