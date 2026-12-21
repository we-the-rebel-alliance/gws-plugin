/**
 * Instants and calendar days as Google answers them: a real Gregorian day, and a date-time with an explicit zone.
 *
 * `Date.parse` reads a value that only looks like one: it rolls `2026-02-30` forward into March, reads an offset-less
 * local time as if it were local to the runtime, and accepts `2026-11-20T10:00Z` without seconds. A snapshot that carried
 * one of those would name a different moment than Google did, so every value is checked here first and refused when it is
 * not exactly what the schema says.
 */

/** A calendar day, YYYY-MM-DD, and nothing more. */
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/u

/** A zoned ISO date-time: a real day, a time to the second, an optional fraction, and `Z` or an explicit offset. */
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/u

/** Whether `value` is a real Gregorian calendar day: `2026-02-30` is not one, and neither is `2026-13-01`. */
export function isCalendarDay(value: string): boolean {
  if (!DAY.test(value)) return false
  const parsed = Date.parse(`${value}T00:00:00Z`)
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value
}

/**
 * A strict zoned ISO date-time's instant in epoch milliseconds, or undefined when the value is not one: the day must
 * exist, the hours are 00..23, the minutes and seconds 00..59, the offset hours 00..23 and its minutes 00..59, and the
 * zone is explicit, so `2026-11-20T10:00`, `2026-11-20T10:00Z` and `2026-02-30T10:00:00Z` are all refused.
 */
export function instantOfDateTime(value: string): number | undefined {
  const match = DATE_TIME.exec(value)
  if (match === null) return undefined
  const [, year, month, day, hour, minute, second, , offsetHour, offsetMinute] = match
  if (!isCalendarDay(`${year}-${month}-${day}`)) return undefined
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return undefined
  if (offsetHour !== undefined && (Number(offsetHour) > 23 || Number(offsetMinute) > 59)) return undefined
  const instant = Date.parse(value)
  return Number.isFinite(instant) ? instant : undefined
}
