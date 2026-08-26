/**
 * 셋탑박스 편성(TimeSchedule) 판정.
 *
 * **어드민(odige)의 `src/lib/devices/timeScheduleUtils.ts` 와 같은 규칙이어야
 * 합니다.** 두 저장소가 나뉘어 있어 코드를 공유할 수 없으므로, 규칙을 바꿀 때는
 * 반드시 양쪽을 같이 고쳐야 합니다. 어긋나면 어드민 타임라인이 거짓말을 합니다.
 *
 * 규칙 요약
 *   - 편성 1건은 `startAt ~ endAt` 연속 구간이고, `dailyWindow` 가 있으면 그
 *     구간 안에서 매일 그 시각에만, `weekdays` 가 있으면 그 요일에만 재생한다.
 *   - **겹쳐도 된다.** 겹치는 동안은 그 플레이리스트들을 이어붙여 순환한다.
 *     우선순위 개념이 없다.
 *   - **배정됐는데 편성이 없는 플레이리스트는 "계속 재생"** 으로 본다.
 *     편성표는 필수가 아니라 좁히고 싶을 때만 쓰는 선택 사항이다.
 *   - 편성이 하나도 없는 시간은 **그날 재생 시간이 가장 긴 편성**이 채운다.
 *
 * 시각은 전부 타임존 오프셋 없는 KST 로컬 문자열("2026-08-24T08:00")이고,
 * 고정 폭이라 사전순 비교가 곧 시간순 비교다. Date 파싱을 거치지 않으므로
 * `new Date("2026-08-24")` 가 UTC 자정으로 읽혀 하루 밀리는 버그가 없다.
 */

export type ScheduleDailyWindow = {
  start: string;
  end: string;
};

export type TimeScheduleEntry = {
  id: string;
  playlistId: number;
  startAt: string;
  endAt: string;
  dailyWindow?: ScheduleDailyWindow | null;
  weekdays?: number[] | null;
  enabled?: boolean;
  memo?: string | null;
};

export const MINUTES_PER_DAY = 24 * 60;

function pad(value: number) {
  return String(value).padStart(2, "0");
}

/** Date -> "2026-08-24" (기기 로컬) */
export function formatLocalDate(date: Date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Date -> "2026-08-24T08:00" (기기 로컬) */
export function formatLocalDateTime(date: Date) {
  return `${formatLocalDate(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function minutesToTime(value: number) {
  return `${pad(Math.floor(value / 60))}:${pad(value % 60)}`;
}

export function timeToMinutes(value: string) {
  const [hour, minute] = String(value || "0:0").split(":").map(Number);
  return (Number(hour) || 0) * 60 + (Number(minute) || 0);
}

/** "2026-08-24" 의 요일을 1=월 … 7=일 로 */
export function getWeekdayNumber(dateString: string) {
  const [year, month, day] = dateString.split("-").map(Number);
  const jsDay = new Date(year, month - 1, day).getDay(); // 0=일
  return jsDay === 0 ? 7 : jsDay;
}

export function isEntryActiveAt(
  entry: TimeScheduleEntry,
  dateString: string,
  minute: number,
) {
  if (entry.enabled === false) return false;
  if (!entry.startAt || !entry.endAt) return false;

  const dateTime = `${dateString}T${minutesToTime(minute)}`;

  // 고정 폭 문자열이라 사전순 비교가 곧 시간순 비교다.
  if (dateTime < entry.startAt) return false;
  if (dateTime >= entry.endAt) return false;

  if (entry.weekdays && entry.weekdays.length > 0) {
    if (!entry.weekdays.includes(getWeekdayNumber(dateString))) return false;
  }

  if (entry.dailyWindow) {
    const start = timeToMinutes(entry.dailyWindow.start);
    const end = timeToMinutes(entry.dailyWindow.end);

    // 자정을 넘는 시간대는 어드민에서 막혀 있으므로 단순 비교로 충분하다.
    if (minute < start || minute >= end) return false;
  }

  return true;
}

/**
 * 그날 이 편성이 재생되는 총 분(minute).
 *
 * 1440번 루프를 돌지 않고 구간을 직접 계산한다. 이 함수는 "편성이 없는 시간을
 * 누가 채울지" 고를 때 **매 분 호출되는 경로**에 있고, 저사양 셋탑박스의 JS
 * 스레드는 이미지 전환 타이머·영상 이벤트·워치독을 모두 처리한다. 편성이
 * 여러 건이면 루프 방식은 회당 수십 ms를 동기로 잡아먹어 재생을 건드릴 수
 * 있다. (편성표를 제대로 채운 기기의 야간·주말은 "활성 편성 0" 상태라
 * 이 경로가 예외가 아니라 정상 상태다.)
 */
export function getEntryActiveMinutes(
  entry: TimeScheduleEntry,
  dateString: string,
) {
  if (entry.enabled === false) return 0;
  if (!entry.startAt || !entry.endAt) return 0;

  if (entry.weekdays && entry.weekdays.length > 0) {
    if (!entry.weekdays.includes(getWeekdayNumber(dateString))) return 0;
  }

  const startDate = entry.startAt.slice(0, 10);
  const endDate = entry.endAt.slice(0, 10);

  // 이 날짜가 구간 밖이면 0분.
  if (startDate > dateString) return 0;
  if (endDate < dateString) return 0;

  // 구간이 이 날짜에서 시작/끝나면 그만큼 잘라낸다.
  let from = startDate === dateString ? timeToMinutes(entry.startAt.slice(11)) : 0;
  let to = endDate === dateString ? timeToMinutes(entry.endAt.slice(11)) : MINUTES_PER_DAY;

  if (entry.dailyWindow) {
    from = Math.max(from, timeToMinutes(entry.dailyWindow.start));
    to = Math.min(to, timeToMinutes(entry.dailyWindow.end));
  }

  return Math.max(0, to - from);
}

/**
 * 편성이 하나도 없는 시간을 대신 채울 편성.
 * 그날 재생 시간이 가장 긴 편성이 맡는다.
 */
export function pickFillerEntry(
  entries: TimeScheduleEntry[],
  dateString: string,
): TimeScheduleEntry | null {
  let best: TimeScheduleEntry | null = null;
  let bestMinutes = 0;

  for (const entry of entries) {
    if (entry.enabled === false) continue;

    const minutes = getEntryActiveMinutes(entry, dateString);

    if (minutes > bestMinutes) {
      best = entry;
      bestMinutes = minutes;
    }
  }

  return best;
}

export type ScheduleResolution = {
  /** 지금 재생해야 하는 플레이리스트 id 목록 */
  playlistIds: number[];
  /** 왜 그렇게 정해졌는지 — 로그로 남겨 나중에 판단을 되짚기 위해 */
  reason: "scheduled" | "filler" | "empty";
  /** 편성 없이 계속 재생으로 간주된 플레이리스트 */
  unscheduledPlaylistIds: number[];
};

/**
 * 지금 이 순간 재생해야 하는 플레이리스트를 정합니다.
 *
 * @param entries              저장된 편성표
 * @param assignedPlaylistIds  기기에 배정된 플레이리스트 (Rails 기준)
 * @param now                  판정 기준 시각(기기 로컬)
 */
export function resolveActivePlaylistIds(
  entries: TimeScheduleEntry[],
  assignedPlaylistIds: number[],
  now: Date = new Date(),
): ScheduleResolution {
  const assigned = new Set(assignedPlaylistIds);

  // 배정되지 않은 플레이리스트의 편성은 무시한다. 배정과 편성이 어긋나도
  // 사고가 나지 않도록 하기 위한 안전장치다.
  const relevant = entries.filter((entry) => assigned.has(Number(entry.playlistId)));

  const covered = new Set(relevant.map((entry) => Number(entry.playlistId)));

  // 편성이 없는 배정 = 계속 재생. 편성표는 필수가 아니다.
  const unscheduledPlaylistIds = assignedPlaylistIds.filter(
    (id) => !covered.has(Number(id)),
  );

  const dateString = formatLocalDate(now);
  const minute = now.getHours() * 60 + now.getMinutes();

  const activeScheduled = relevant
    .filter((entry) => isEntryActiveAt(entry, dateString, minute))
    .map((entry) => Number(entry.playlistId));

  const active = Array.from(
    new Set([...unscheduledPlaylistIds.map(Number), ...activeScheduled]),
  );

  if (active.length > 0) {
    return { playlistIds: active, reason: "scheduled", unscheduledPlaylistIds };
  }

  const filler = pickFillerEntry(relevant, dateString);

  if (filler) {
    return {
      playlistIds: [Number(filler.playlistId)],
      reason: "filler",
      unscheduledPlaylistIds,
    };
  }

  return { playlistIds: [], reason: "empty", unscheduledPlaylistIds };
}

/** Firestore 문서에서 읽은 값을 편성 배열로 정리 */
export function parseScheduleEntries(data: any): TimeScheduleEntry[] {
  const entries = Array.isArray(data?.entries) ? data.entries : [];

  return entries
    .filter((entry: any) => entry && entry.startAt && entry.endAt)
    .map((entry: any) => ({
      id: String(entry.id ?? ""),
      playlistId: Number(entry.playlistId),
      startAt: String(entry.startAt),
      endAt: String(entry.endAt),
      dailyWindow: entry.dailyWindow ?? null,
      weekdays: Array.isArray(entry.weekdays) ? entry.weekdays.map(Number) : null,
      enabled: entry.enabled !== false,
      memo: entry.memo ?? null,
    }))
    .filter((entry: TimeScheduleEntry) => Number.isFinite(entry.playlistId));
}
