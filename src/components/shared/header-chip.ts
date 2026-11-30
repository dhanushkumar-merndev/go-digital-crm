/**
 * One shape for the small controls along the top of a workspace: the AI credit balance,
 * dealership, date, Quick add and a page's refresh button. Same height and the same
 * half-rounded corners, so they read as one row instead of a mix of pills and boxes.
 */
export const headerChipShape = 'h-9 rounded-lg px-3 text-[11px] font-medium';

/** A read-only chip: white with a border, like the date. */
export const headerChipClass = `inline-flex items-center gap-2 border bg-white text-heading-soft ${headerChipShape}`;
