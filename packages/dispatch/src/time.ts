/** The calendar day in Lagos (UTC+1, no daylight saving) for a moment, as YYYY-MM-DD. */
export const lagosDay = (d: Date) => new Date(d.getTime() + 3_600_000).toISOString().slice(0, 10);

/** The time of day in Lagos (UTC+1), as HH:MM, for messages. */
export const lagosTime = (d: Date) => new Date(d.getTime() + 3_600_000).toISOString().slice(11, 16);
