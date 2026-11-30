/** The calendar day in Lagos (UTC+1, no daylight saving) for a moment, as YYYY-MM-DD. */
export const lagosDay = (d: Date) => new Date(d.getTime() + 3_600_000).toISOString().slice(0, 10);
