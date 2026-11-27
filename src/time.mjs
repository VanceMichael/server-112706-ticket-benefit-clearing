// 活动日时间工具：权益与设备配额均按 UTC+08:00 的本地时刻表达，
// 窗口一律“含开始、不含结束”（见 docs/sources.md）。

export const ZONE_OFFSET_MS = 8 * 60 * 60 * 1000;

/**
 * 将活动日本地的 HH:MM 转为 UTC 毫秒时间戳。
 * @param {string} eventDate 本地活动日期，如 2027-03-18
 * @param {string} hhmm 本地时刻，如 11:30
 */
export function localAt(eventDate, hhmm) {
  const [year, month, day] = eventDate.split('-').map(Number);
  const [hour, minute] = hhmm.split(':').map(Number);
  const localMidnight = Date.UTC(year, month - 1, day, 0, 0);
  return localMidnight + (hour * 60 + minute) * 60_000 - ZONE_OFFSET_MS;
}

/** 半开区间 [start, end) 判定。 */
export function inHalfOpenWindow(atMs, startMs, endMs) {
  return atMs >= startMs && atMs < endMs;
}

/** 毫秒时间戳对应的 UTC 日历日，用于回执 receivedOn 这类日期字段比较。 */
export function utcDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/** 'YYYY-MM-DD' 转为该日 UTC 零点（收到日按整日比较）。 */
export function dayStart(receivedOn) {
  const [year, month, day] = receivedOn.split('-').map(Number);
  return Date.UTC(year, month - 1, day);
}

/** ISO 时间字符串转毫秒；缺值返回 null。 */
export function instantOrNull(iso) {
  return iso == null ? null : Date.parse(iso);
}
