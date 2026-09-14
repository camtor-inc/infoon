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
 *   - `dailyWindow` 는 **자정을 넘어도 된다.** `22:00~02:00` 이면 그 날짜의
 *     00:00~02:00 과 22:00~24:00 두 구간이 활성이다. (아래 참고)
 *
 * 시각은 전부 타임존 오프셋 없는 KST 로컬 문자열("2026-08-24T08:00")이고,
 * 고정 폭이라 사전순 비교가 곧 시간순 비교다. Date 파싱을 거치지 않으므로
 * `new Date("2026-08-24")` 가 UTC 자정으로 읽혀 하루 밀리는 버그가 없다.
 *
 * ── 고정 폭 전제를 지키는 방법 ─────────────────────────────────
 * 사전순 비교는 **형식이 정확할 때만** 시간순 비교가 된다. 어드민이 초를 붙여
 * 보내거나("...T08:00:00") ISO/UTC 로 보내면("...T08:00:00.000Z") 오류가 아니라
 * **그럴듯하게 틀린 판정**이 조용히 통과한다(각각 시작 경계 1분 밀림, 9시간
 * 어긋남). 그래서 `parseScheduleEntries` 가 입력을 정규화하고, 정규화할 수 없는
 * 항목은 버리면서 이유를 `onInvalid` 로 알린다. 판정 함수들은 정규화된 값만
 * 받는다고 가정한다.
 *
 * ── 자정을 넘는 dailyWindow ────────────────────────────────────
 * 예전에는 `minute < start || minute >= end` 단순 비교였고, 어드민이 자정 넘김을
 * 막고 있다는 전제였다. 그런데 그 전제가 깨지면(어드민 규칙 변경, 수동 데이터
 * 주입) 그 편성은 **하루 24시간 전부 비활성**이 되고 채우기 후보에서도 빠져서,
 * 아무 흔적 없이 재생되지 않았다. 어드민이 다른 저장소라 감지할 방법도 없었다.
 * 지금은 활성 구간을 먼저 구간 배열로 만들고(getEntryActiveRanges) 판정과
 * 재생 시간 계산이 **그 하나를 같이 쓴다.** 두 곳이 따로 계산하다 어긋나는
 * 경로 자체를 없앤 것이다.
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

// ── 입력 정규화 ─────────────────────────────────────────────────
//
// 초·밀리초는 잘라내고 시각은 두 자리로 채운다. **타임존이 붙은 값은 받지
// 않는다** — "...T08:00:00.000Z" 를 로컬 문자열처럼 비교하면 9시간 어긋난
// 판정이 오류 없이 통과하기 때문이다. 정규화된 결과는 항상 고정 폭이다.

const LOCAL_DATE_TIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/;

const LOCAL_TIME_PATTERN = /^(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/;

function isRealDate(year: number, month: number, day: number) {
  const probe = new Date(year, month - 1, day);

  return (
    probe.getFullYear() === year &&
    probe.getMonth() === month - 1 &&
    probe.getDate() === day
  );
}

/** "2026-08-24T8:00:00" -> "2026-08-24T08:00". 읽을 수 없으면 null. */
export function normalizeLocalDateTime(value: unknown): string | null {
  if (typeof value !== "string") return null;

  const matched = LOCAL_DATE_TIME_PATTERN.exec(value.trim());

  if (!matched) return null;

  const [, year, month, day, hour, minute] = matched;

  if (Number(hour) > 23 || Number(minute) > 59) return null;
  if (!isRealDate(Number(year), Number(month), Number(day))) return null;

  return `${year}-${month}-${day}T${pad(Number(hour))}:${minute}`;
}

/** "9:00" -> "09:00". 읽을 수 없으면 null. */
export function normalizeLocalTime(value: unknown): string | null {
  if (typeof value !== "string") return null;

  const matched = LOCAL_TIME_PATTERN.exec(value.trim());

  if (!matched) return null;

  const [, hour, minute] = matched;

  if (Number(hour) > 23 || Number(minute) > 59) return null;

  return `${pad(Number(hour))}:${minute}`;
}

// ── 활성 구간 계산 ──────────────────────────────────────────────

export type MinuteRange = {
  /** 포함 */
  from: number;
  /** 제외 */
  to: number;
};

/**
 * 그날 이 편성이 활성인 구간들(분, `[from, to)`).
 *
 * 판정(isEntryActiveAt)과 재생 시간(getEntryActiveMinutes)이 **둘 다 이 함수를
 * 쓴다.** 예전에는 각자 계산해서, 한쪽만 고치면 "타임라인에는 나오는데 재생은
 * 안 되는" 어긋남이 생길 수 있었다.
 *
 * 1440번 루프를 돌지 않고 구간을 직접 계산한다. 이 계산은 "편성이 없는 시간을
 * 누가 채울지" 고를 때 **매 분 호출되는 경로**에 있고, 저사양 셋탑박스의 JS
 * 스레드는 이미지 전환 타이머·영상 이벤트·워치독을 모두 처리한다.
 */
export function getEntryActiveRanges(
  entry: TimeScheduleEntry,
  dateString: string,
): MinuteRange[] {
  if (entry.enabled === false) return [];
  if (!entry.startAt || !entry.endAt) return [];

  if (entry.weekdays && entry.weekdays.length > 0) {
    if (!entry.weekdays.includes(getWeekdayNumber(dateString))) return [];
  }

  const startDate = entry.startAt.slice(0, 10);
  const endDate = entry.endAt.slice(0, 10);

  // 이 날짜가 연속 구간 밖이면 활성 구간이 없다.
  if (startDate > dateString) return [];
  if (endDate < dateString) return [];

  // 연속 구간이 이 날짜에서 차지하는 범위. 시작/종료 날짜에서는 그만큼 잘린다.
  const spanFrom =
    startDate === dateString ? timeToMinutes(entry.startAt.slice(11)) : 0;
  const spanTo =
    endDate === dateString
      ? timeToMinutes(entry.endAt.slice(11))
      : MINUTES_PER_DAY;

  if (spanTo <= spanFrom) return [];

  if (!entry.dailyWindow) {
    return [{ from: spanFrom, to: spanTo }];
  }

  const windowStart = timeToMinutes(entry.dailyWindow.start);
  const windowEnd = timeToMinutes(entry.dailyWindow.end);

  // start == end 는 폭 0으로 본다(예전 단순 비교와 같은 결과).
  // start > end 는 자정을 넘는 시간대라 두 구간으로 쪼갠다.
  const windows: MinuteRange[] =
    windowStart < windowEnd
      ? [{ from: windowStart, to: windowEnd }]
      : windowStart > windowEnd
        ? [
            { from: 0, to: windowEnd },
            { from: windowStart, to: MINUTES_PER_DAY },
          ]
        : [];

  const ranges: MinuteRange[] = [];

  for (const window of windows) {
    const from = Math.max(window.from, spanFrom);
    const to = Math.min(window.to, spanTo);

    if (to > from) {
      ranges.push({ from, to });
    }
  }

  return ranges;
}

export function isEntryActiveAt(
  entry: TimeScheduleEntry,
  dateString: string,
  minute: number,
) {
  return getEntryActiveRanges(entry, dateString).some(
    (range) => minute >= range.from && minute < range.to,
  );
}

/** 그날 이 편성이 재생되는 총 분(minute). */
export function getEntryActiveMinutes(
  entry: TimeScheduleEntry,
  dateString: string,
) {
  return getEntryActiveRanges(entry, dateString).reduce(
    (total, range) => total + (range.to - range.from),
    0,
  );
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
  /**
   * 왜 그렇게 정해졌는지 — 로그로 남겨 나중에 판단을 되짚기 위해.
   *
   *   scheduled  편성(또는 편성 없는 배정)이 지금 활성이다
   *   fallback   활성이 없어서 **꺼둔 편성을 되살렸다** (아래 설명)
   *   filler     되살릴 것도 없어서 그날 재생 시간이 가장 긴 편성이 채웠다
   *   empty      채울 것조차 없다
   */
  reason: "scheduled" | "filler" | "fallback" | "empty";
  /** 편성 없이 계속 재생으로 간주된 플레이리스트 */
  unscheduledPlaylistIds: number[];
};

/**
 * 꺼둔 편성을 마지막 수단으로 되살린다.
 *
 * **왜 필요한가**: 선생님이 캠토 콘텐츠를 끄고 자기 콘텐츠에 기간을 걸면,
 * 그 기간이 지난 뒤 틀 것이 하나도 없어진다. 캠토는 꺼져 있고 자기 콘텐츠는
 * 만료됐기 때문이다. 예전에는 그때 `empty` 가 되어 **만료된 콘텐츠가 계속
 * 나갔다**(KEEP_PLAYING_WHEN_SCHEDULE_EMPTY). 지난주 콘텐츠가 학교에 계속
 * 걸려 있는 상태다.
 *
 * 그래서 "끄기"의 뜻을 **"다른 것이 나가는 동안만 끈다"** 로 정했다.
 * 나갈 것이 없어지면 꺼둔 것이라도 되살린다. 캠토는 사업상 계속 나가야 하고,
 * 오래된 콘텐츠가 남아 있는 것보다 낫다.
 *
 * **앱은 "캠토"라는 개념을 모른다.** 그래서 캠토만 골라 되살리지 않고
 * "지금 구간 안인데 꺼져 있는 편성"을 되살린다. 실제로 이 조건에 걸리는 것은
 * 선생님이 끈 캠토(어드민이 만드는 2000~2099 stub)와 어드민이 의도적으로 끈
 * 편성뿐이다. 어드민(odige)의 `buildTimeline` 도 같은 규칙이어야 한다.
 *
 * `enabled` 만 무시하고 나머지(구간·요일·시간대)는 그대로 본다. 지난달에 끝난
 * 편성을 되살리지는 않는다.
 *
 * **채우기(pickFillerEntry)보다 먼저 본다.** 채우기는 "빈 시간에 TV를 비워두지
 * 않는다"는 규칙이고 이건 "기본으로 나가야 할 것을 되돌린다"는 규칙이라,
 * 기본이 있으면 기본이 먼저다.
 */
function pickDisabledFallback(
  entries: TimeScheduleEntry[],
  dateString: string,
  minute: number,
): number[] {
  const revived = entries
    .filter((entry) => entry.enabled === false)
    .filter((entry) =>
      isEntryActiveAt({ ...entry, enabled: true }, dateString, minute),
    )
    .map((entry) => Number(entry.playlistId));

  return Array.from(new Set(revived));
}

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

  // 꺼둔 편성을 **채우기보다 먼저** 되살린다.
  //
  // 순서를 거꾸로 뒀다가 실기기에서 틀린 것이 드러났다. 선생님이 캠토를 끄고
  // 이미지 하나에 09:00~10:00 을 걸면, 10시가 지난 뒤에도 **그 이미지가 하루
  // 종일 나갔다.** 그날 편성이 걸린 것이 그 이미지뿐이라 "그날 재생 시간이
  // 가장 긴 편성"(60분)으로 채우기 담당이 돼버리기 때문이다.
  //
  // 채우기는 "빈 시간에 TV를 비워두지 않는다"는 규칙이고, 되살리기는 "기본으로
  // 나가야 할 것을 되돌린다"는 규칙이다. **기본이 있으면 기본이 먼저다.**
  // 꺼둔 것이 없는 기기에서는 예전처럼 채우기가 그대로 동작한다.
  const revived = pickDisabledFallback(relevant, dateString, minute);

  if (revived.length > 0) {
    return { playlistIds: revived, reason: "fallback", unscheduledPlaylistIds };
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

// ── 파싱 ────────────────────────────────────────────────────────

export type ScheduleInvalidReason =
  | "NOT_AN_OBJECT"
  | "BAD_PLAYLIST_ID"
  | "BAD_START_AT"
  | "BAD_END_AT"
  | "BAD_RANGE_ORDER"
  | "BAD_DAILY_WINDOW"
  | "BAD_WEEKDAYS"
  | "ENTRIES_NOT_A_LIST";

export type ScheduleInvalidEntry = {
  /** 읽을 수 있었으면 그 편성 id, 아니면 "" */
  id: string;
  reason: ScheduleInvalidReason;
  /** 어느 값이 문제였는지 (원본 그대로, 로그로 보내 원인을 짚기 위해) */
  value: unknown;
};

/**
 * Firestore 문서에서 읽은 값을 편성 배열로 정리.
 *
 * 형식을 정규화하고, 정규화할 수 없는 항목은 **버린다.** 잘못된 값 하나로
 * 전체 편성을 못 쓰게 만들지는 않되, 조용히 버리지도 않는다 — `onInvalid` 로
 * 이유를 넘겨서 호출 측이 로그로 남길 수 있게 한다. 그게 없으면 "편성을
 * 넣었는데 안 나온다"를 운영에서 진단할 방법이 없다.
 */
export function parseScheduleEntries(
  data: any,
  onInvalid?: (invalid: ScheduleInvalidEntry) => void,
): TimeScheduleEntry[] {
  const result: TimeScheduleEntry[] = [];

  const reject = (
    id: unknown,
    reason: ScheduleInvalidReason,
    value: unknown,
  ) => {
    onInvalid?.({ id: id == null ? "" : String(id), reason, value });
  };

  // entries 가 있긴 한데 배열이 아니면 알린다.
  //
  // 예전에는 조용히 빈 배열이 됐다. 결과는 "편성 없는 기기" = 배정된 것
  // 전부 재생(선생님이 꺼둔 캠토까지)인데, 운영에서는 "원래 편성이 없는
  // 기기"와 구분할 방법이 전혀 없었다. camtor-server 는 같은 경우에
  // ENTRIES_NOT_A_LIST 를 남긴다.
  // 문서가 아예 없는 경우(data == null)는 정상이므로 알리지 않는다.
  if (data && data.entries != null && !Array.isArray(data.entries)) {
    reject("", "ENTRIES_NOT_A_LIST", data.entries);
  }

  const rawEntries = Array.isArray(data?.entries) ? data.entries : [];

  for (const raw of rawEntries) {
    if (!raw || typeof raw !== "object") {
      reject("", "NOT_AN_OBJECT", raw);
      continue;
    }

    // `Number(null)` 은 0 이고 `Number.isFinite(0)` 은 true 라, 그냥 Number 로
    // 변환하면 id 가 없는 편성이 **"0번 플레이리스트의 편성"으로 둔갑한다.**
    // 그 유령 편성은 어느 배정에도 걸리지 않아 조용히 무시되지만, 어드민에서는
    // 편성을 넣은 것처럼 보인다. playlist.ts 의 parsePlaylistId 와 같은 방어다.
    const playlistId =
      raw.playlistId === null ||
      raw.playlistId === undefined ||
      raw.playlistId === ""
        ? NaN
        : Number(raw.playlistId);

    if (!Number.isFinite(playlistId)) {
      reject(raw.id, "BAD_PLAYLIST_ID", raw.playlistId);
      continue;
    }

    const startAt = normalizeLocalDateTime(raw.startAt);

    if (!startAt) {
      reject(raw.id, "BAD_START_AT", raw.startAt);
      continue;
    }

    const endAt = normalizeLocalDateTime(raw.endAt);

    if (!endAt) {
      reject(raw.id, "BAD_END_AT", raw.endAt);
      continue;
    }

    // 고정 폭이라 사전순 비교가 곧 시간순 비교다.
    if (endAt <= startAt) {
      reject(raw.id, "BAD_RANGE_ORDER", { startAt: raw.startAt, endAt: raw.endAt });
      continue;
    }

    let dailyWindow: ScheduleDailyWindow | null = null;

    if (raw.dailyWindow) {
      const start = normalizeLocalTime(raw.dailyWindow.start);
      const end = normalizeLocalTime(raw.dailyWindow.end);

      if (!start || !end) {
        reject(raw.id, "BAD_DAILY_WINDOW", raw.dailyWindow);
        continue;
      }

      // 시작과 끝이 같으면 **길이 0** 이라 영영 재생되지 않는다.
      //
      // 그런데 그 편성은 "편성이 붙어 있는 것"으로는 세어지기 때문에
      // "편성 없는 배정 = 계속 재생"에서도 빠지고, 활성 0분이라 채우기
      // 후보도 되살리기 후보도 아니다. 결과가 reason:"empty" 로 나와
      // 직전 재생이 그대로 남는다 — 아무 흔적 없이.
      // start > end(자정 넘김)는 지원하므로 여기서 걸리지 않는다.
      if (start === end) {
        reject(raw.id, "BAD_DAILY_WINDOW", raw.dailyWindow);
        continue;
      }

      dailyWindow = { start, end };
    }

    // 요일은 1=월 … 7=일. 잘못된 값은 **거른 뒤 계속하지 않고 항목을 버린다.**
    // 어드민이 JS 관습대로 0=일 을 보내면, 걸러서 빈 배열이 될 때 "요일 제한
    // 없음"이 되어 재생하지 말아야 할 날에 재생된다. 조용히 넓히는 쪽이
    // 아무것도 안 나오는 쪽보다 나쁘다.
    let weekdays: number[] | null = null;

    if (raw.weekdays !== null && raw.weekdays !== undefined) {
      // 배열이 아닌 값도 버린다.
      //
      // 예전에는 Array.isArray 가 아니면 **아무 말 없이 지나가 weekdays 가
      // null(= 요일 제한 없음)** 이 됐다. "월요일만" 편성이 7일 내내
      // 재생되는데 SCHEDULE_INVALID_ENTRY 는 한 줄도 안 나갔다.
      // 바로 위 주석이 막으려던 것이 정확히 이 경우다.
      // camtor-server 도 같은 입력을 BAD_WEEKDAYS 로 버린다.
      if (!Array.isArray(raw.weekdays)) {
        reject(raw.id, "BAD_WEEKDAYS", raw.weekdays);
        continue;
      }

      const parsedWeekdays = raw.weekdays.map(Number);

      const hasBadWeekday = parsedWeekdays.some(
        (day: number) => !Number.isInteger(day) || day < 1 || day > 7,
      );

      if (hasBadWeekday) {
        reject(raw.id, "BAD_WEEKDAYS", raw.weekdays);
        continue;
      }

      // 빈 배열은 예전부터 "요일 제한 없음" 이었다. 그대로 둔다.
      weekdays = parsedWeekdays;
    }

    result.push({
      id: String(raw.id ?? ""),
      playlistId,
      startAt,
      endAt,
      dailyWindow,
      weekdays,
      enabled: raw.enabled !== false,
      memo: raw.memo ?? null,
    });
  }

  return result;
}
