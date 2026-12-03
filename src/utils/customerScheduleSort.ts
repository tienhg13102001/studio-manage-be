export const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

/** Convert a Date or ISO string to `YYYY-MM-DD` in Vietnam timezone (UTC+7). */
export const vnDayKey = (d: Date | string): string =>
  new Date(new Date(d).getTime() + VN_OFFSET_MS).toISOString().slice(0, 10);

/**
 * Pick the representative shoot date among active schedules for a class:
 * earliest upcoming date (>= todayKey) if any; otherwise latest past date; otherwise null.
 */
export const pickRepresentativeShootDate = (dates: Date[], todayKey: string): Date | null => {
  if (dates.length === 0) return null;

  const upcoming = dates.filter((d) => vnDayKey(d) >= todayKey);
  if (upcoming.length > 0) {
    return upcoming.reduce((earliest, cur) =>
      cur.getTime() < earliest.getTime() ? cur : earliest,
    );
  }

  return dates.reduce((latest, cur) => (cur.getTime() > latest.getTime() ? cur : latest));
};

interface SortableCustomerRow {
  shootDate?: Date | null;
  createdAt?: Date | string | null;
}

const getBucket = (shootDate: Date | null | undefined, todayKey: string): 0 | 1 | 2 => {
  if (!shootDate) return 2;
  return vnDayKey(shootDate) >= todayKey ? 0 : 1;
};

const toTimeMs = (value: Date | string | null | undefined): number => {
  if (!value) return 0;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : 0;
};

/**
 * Sort classes by nearest shoot date:
 * 0) upcoming (including today) ascending,
 * 1) past descending (most recent past first),
 * 2) unscheduled,
 * tie-broken by createdAt descending.
 */
export const compareByNearestShoot = (
  a: SortableCustomerRow,
  b: SortableCustomerRow,
  todayKey: string,
): number => {
  const bucketA = getBucket(a.shootDate, todayKey);
  const bucketB = getBucket(b.shootDate, todayKey);
  if (bucketA !== bucketB) return bucketA - bucketB;

  if (bucketA === 0 && a.shootDate && b.shootDate) {
    const dayDiff = vnDayKey(a.shootDate).localeCompare(vnDayKey(b.shootDate));
    if (dayDiff !== 0) return dayDiff;
    const timeDiff = a.shootDate.getTime() - b.shootDate.getTime();
    if (timeDiff !== 0) return timeDiff;
  } else if (bucketA === 1 && a.shootDate && b.shootDate) {
    const dayDiff = vnDayKey(b.shootDate).localeCompare(vnDayKey(a.shootDate));
    if (dayDiff !== 0) return dayDiff;
    const timeDiff = b.shootDate.getTime() - a.shootDate.getTime();
    if (timeDiff !== 0) return timeDiff;
  }

  return toTimeMs(b.createdAt) - toTimeMs(a.createdAt);
};
