/** What a bureau can have answered about one item of an earlier dispute. Imported by the wizard, so no server code here. */
export const EARLIER_ITEM_RESULTS = ['verified', 'updated', 'deleted', 'frivolous'] as const;
export type EarlierItemResult = (typeof EARLIER_ITEM_RESULTS)[number];
