import { fillFedSlots } from '../fill.js';

/** `fed`'s fillers for a test at the `all` level: the real ones, which load no client until one is asked for. */
export function fillFedForTests(): void {
  fillFedSlots();
}
