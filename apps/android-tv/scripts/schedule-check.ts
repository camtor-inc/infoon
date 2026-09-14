/**
 * 편성 판정·필터 자가 점검.
 *
 *   npx tsx scripts/schedule-check.ts
 *
 * 테스트 러너가 없는 저장소라 실행 가능한 스크립트로 둔다.
 * **SCHEDULE_ENABLED 를 켜기 전에 반드시 한 번 돌릴 것.**
 * 가장 중요한 항목은 "flatten == legacy" — 편성을 꺼도 재생 목록이
 * 지금까지와 완전히 같은지를 보장한다.
 */
import {
  extractContentsForDevice,
  extractPlaylistBucketsForDevice,
  flattenPlaylistBuckets,
} from "../src/lib/playlist";
import {
  formatLocalDate,
  getEntryActiveMinutes,
  isEntryActiveAt,
  normalizeLocalDateTime,
  normalizeLocalTime,
  parseScheduleEntries,
  resolveActivePlaylistIds,
  ScheduleInvalidEntry,
  TimeScheduleEntry,
} from "../src/lib/timeSchedule";

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, extra?: unknown) {
  if (cond) { pass++; return; }
  fail++;
  console.log("FAIL:", name, extra ?? "");
}

const res = {
  data: [
    {
      id: 12,
      playlists: [
        { id: 100, duration: 7, contents: [
          { id: 1, file_url: "https://x/a.jpg" },
          { id: 2, file_url: "https://x/b.mp4", duration: 30 },
          { id: 3, url: "" },
        ]},
        { id: 200, duration: 5, contents: [
          { id: 4, file_url: "https://x/c.png" },
        ]},
        { id: null, duration: 5, contents: [
          { id: 9, file_url: "https://x/orphan.png" },
        ]},
      ],
    },
    { id: 99, playlists: [{ id: 999, contents: [{ id: 5, file_url: "https://x/z.jpg" }] }] },
  ],
};

// 1) 기존 함수 == 버킷 평탄화 (편성 OFF 에서 동작이 그대로여야 한다)
const buckets = extractPlaylistBucketsForDevice(res, "12");
const legacy = extractContentsForDevice(res, "12");
ok("flatten == legacy", JSON.stringify(flattenPlaylistBuckets(buckets)) === JSON.stringify(legacy));
ok("빈 url 은 제외", legacy.length === 4, legacy.length);
ok("플레이리스트 duration 상속", legacy[0].duration === 7, legacy[0].duration);
ok("콘텐츠 duration 우선", legacy[1].duration === 30);
ok("video 판정", legacy[1].type === "video");
ok("다른 기기 콘텐츠 미포함", !legacy.some((c) => c.url.includes("z.jpg")));

// 2) 필터
ok("100만 허용", flattenPlaylistBuckets(buckets, [100]).map((c) => c.id).join() === "1,2,9",
   flattenPlaylistBuckets(buckets, [100]).map((c) => c.id).join());
ok("id 없는 플리는 항상 포함", flattenPlaylistBuckets(buckets, [200]).some((c) => c.id === 9));
ok("빈 허용목록이면 id 없는 것만", flattenPlaylistBuckets(buckets, []).map((c) => c.id).join() === "9");

// 3) 편성 판정 → 필터 결합
const entries: TimeScheduleEntry[] = [
  { id: "e1", playlistId: 200, startAt: "2026-08-01T00:00", endAt: "2026-12-31T23:59",
    dailyWindow: { start: "09:00", end: "12:00" }, weekdays: null, enabled: true },
];
const assigned = [100, 200];

function at(iso: string) { return new Date(iso); }

const inWindow = resolveActivePlaylistIds(entries, assigned, at("2026-08-27T10:00:00"));
ok("창 안: 100(미편성) + 200", [...inWindow.playlistIds].sort().join() === "100,200", inWindow);

const outWindow = resolveActivePlaylistIds(entries, assigned, at("2026-08-27T16:00:00"));
ok("창 밖: 100만", outWindow.playlistIds.join() === "100", outWindow);
ok("창 밖 reason=scheduled", outWindow.reason === "scheduled");

// 배정된 게 전부 편성을 갖고 전부 지난 경우 → empty
const expired: TimeScheduleEntry[] = [
  { id: "e2", playlistId: 100, startAt: "2026-08-01T00:00", endAt: "2026-08-02T00:00", dailyWindow: null, weekdays: null, enabled: true },
  { id: "e3", playlistId: 200, startAt: "2026-08-01T00:00", endAt: "2026-08-02T00:00", dailyWindow: null, weekdays: null, enabled: true },
];
const gone = resolveActivePlaylistIds(expired, assigned, at("2026-08-27T16:00:00"));
ok("전부 만료 → empty", gone.reason === "empty" && gone.playlistIds.length === 0, gone);

// 편성표가 아예 없으면 전부 재생 (지금까지의 동작)
const none = resolveActivePlaylistIds([], assigned, at("2026-08-27T03:00:00"));
ok("편성 없음 → 전부", [...none.playlistIds].sort().join() === "100,200");

// 창 밖이지만 채우기가 있는 경우
const bothScheduled: TimeScheduleEntry[] = [
  { id: "e4", playlistId: 100, startAt: "2026-08-01T00:00", endAt: "2026-12-31T23:59",
    dailyWindow: { start: "08:00", end: "18:00" }, weekdays: null, enabled: true },
  { id: "e5", playlistId: 200, startAt: "2026-08-01T00:00", endAt: "2026-12-31T23:59",
    dailyWindow: { start: "09:00", end: "12:00" }, weekdays: null, enabled: true },
];
const night = resolveActivePlaylistIds(bothScheduled, assigned, at("2026-08-27T23:00:00"));
ok("야간 → 가장 긴 편성이 채움(100)", night.reason === "filler" && night.playlistIds.join() === "100", night);

// ── 4) 입력 정규화 ────────────────────────────────────────────
// 사전순 비교는 형식이 정확할 때만 시간순 비교가 된다. 형식이 어긋난 값을
// 그대로 통과시키면 오류가 아니라 "그럴듯하게 틀린 판정"이 나온다.
ok("정상 형식 통과", normalizeLocalDateTime("2026-09-07T08:00") === "2026-09-07T08:00");
ok("초는 잘라낸다", normalizeLocalDateTime("2026-09-07T08:00:00") === "2026-09-07T08:00",
   normalizeLocalDateTime("2026-09-07T08:00:00"));
ok("밀리초도 잘라낸다", normalizeLocalDateTime("2026-09-07T08:00:00.500") === "2026-09-07T08:00");
ok("한 자리 시각은 채운다", normalizeLocalDateTime("2026-09-07T8:00") === "2026-09-07T08:00");
ok("ISO/UTC 는 거부", normalizeLocalDateTime("2026-09-07T08:00:00.000Z") === null,
   normalizeLocalDateTime("2026-09-07T08:00:00.000Z"));
ok("오프셋 붙은 값도 거부", normalizeLocalDateTime("2026-09-07T08:00+09:00") === null);
ok("없는 날짜는 거부", normalizeLocalDateTime("2026-02-30T08:00") === null);
ok("범위 밖 시각은 거부", normalizeLocalDateTime("2026-09-07T24:00") === null);
ok("시각 정규화", normalizeLocalTime("9:00") === "09:00" && normalizeLocalTime("22:00:00") === "22:00");
ok("잘못된 시각 거부", normalizeLocalTime("25:00") === null && normalizeLocalTime("아침") === null);

// ── 5) 파싱: 잘못된 항목은 버리고 이유를 알린다 ──────────────
const dropped: ScheduleInvalidEntry[] = [];

const parsed = parseScheduleEntries(
  {
    entries: [
      // 살아남아야 하는 것 (초만 붙은 정상 편성)
      { id: "keep", playlistId: 100, startAt: "2026-09-01T08:00:00", endAt: "2026-09-30T18:00:00" },
      // 버려야 하는 것들
      { id: "utc", playlistId: 100, startAt: "2026-09-01T08:00:00.000Z", endAt: "2026-09-30T18:00" },
      { id: "order", playlistId: 100, startAt: "2026-09-30T18:00", endAt: "2026-09-01T08:00" },
      { id: "same", playlistId: 100, startAt: "2026-09-01T08:00", endAt: "2026-09-01T08:00" },
      { id: "noid", playlistId: null, startAt: "2026-09-01T08:00", endAt: "2026-09-30T18:00" },
      { id: "win", playlistId: 100, startAt: "2026-09-01T00:00", endAt: "2026-09-30T00:00",
        dailyWindow: { start: "아침", end: "18:00" } },
      { id: "dow", playlistId: 100, startAt: "2026-09-01T00:00", endAt: "2026-09-30T00:00",
        weekdays: [0, 1] },
      "문자열",
    ],
  },
  (invalid) => dropped.push(invalid),
);

ok("정상 1건만 남는다", parsed.length === 1 && parsed[0].id === "keep", parsed);
ok("초는 정규화되어 저장", parsed[0].startAt === "2026-09-01T08:00", parsed[0].startAt);
ok("버린 건수", dropped.length === 7, dropped.length);
ok("UTC 는 BAD_START_AT", dropped.find((d) => d.id === "utc")?.reason === "BAD_START_AT");
ok("역순은 BAD_RANGE_ORDER", dropped.find((d) => d.id === "order")?.reason === "BAD_RANGE_ORDER");
ok("같은 시각도 BAD_RANGE_ORDER", dropped.find((d) => d.id === "same")?.reason === "BAD_RANGE_ORDER");
ok("id 없는 플리는 BAD_PLAYLIST_ID", dropped.find((d) => d.id === "noid")?.reason === "BAD_PLAYLIST_ID");
ok("잘못된 창은 BAD_DAILY_WINDOW", dropped.find((d) => d.id === "win")?.reason === "BAD_DAILY_WINDOW");
// 0=일 을 걸러 빈 배열로 만들면 "요일 제한 없음"이 되어 재생하면 안 되는 날에
// 재생된다. 조용히 넓히지 않고 항목을 버려야 한다.
ok("0=일 은 BAD_WEEKDAYS", dropped.find((d) => d.id === "dow")?.reason === "BAD_WEEKDAYS");
ok("빈 weekdays 는 제한 없음", parseScheduleEntries({
  entries: [{ id: "e", playlistId: 1, startAt: "2026-09-01T00:00", endAt: "2026-09-30T00:00", weekdays: [] }],
})[0].weekdays?.length === 0);

// ── 6) 자정을 넘는 dailyWindow ────────────────────────────────
// 예전에는 이 편성이 하루 24시간 전부 비활성이 되고 채우기 후보에서도 빠져서,
// 아무 흔적 없이 재생되지 않았다.
const overnight: TimeScheduleEntry = {
  id: "n1", playlistId: 100,
  startAt: "2026-09-01T00:00", endAt: "2026-12-31T00:00",
  dailyWindow: { start: "22:00", end: "02:00" }, weekdays: null, enabled: true,
};

ok("자정넘김 23:00 활성", isEntryActiveAt(overnight, "2026-09-07", 23 * 60));
ok("자정넘김 01:00 활성", isEntryActiveAt(overnight, "2026-09-07", 60));
ok("자정넘김 22:00 경계 포함", isEntryActiveAt(overnight, "2026-09-07", 22 * 60));
ok("자정넘김 02:00 경계 제외", !isEntryActiveAt(overnight, "2026-09-07", 2 * 60));
ok("자정넘김 12:00 비활성", !isEntryActiveAt(overnight, "2026-09-07", 12 * 60));
ok("자정넘김 분량 = 240분", getEntryActiveMinutes(overnight, "2026-09-07") === 240,
   getEntryActiveMinutes(overnight, "2026-09-07"));

// 시작 날짜에서는 startAt 이전이 잘려야 한다 (09-01 08:00 시작 → 00~02시 구간 없음)
const overnightStart: TimeScheduleEntry = { ...overnight, startAt: "2026-09-01T08:00" };
ok("시작일 앞쪽 구간은 잘린다", !isEntryActiveAt(overnightStart, "2026-09-01", 60));
ok("시작일 뒤쪽 구간은 남는다", isEntryActiveAt(overnightStart, "2026-09-01", 23 * 60));
ok("시작일 분량 = 120분", getEntryActiveMinutes(overnightStart, "2026-09-01") === 120,
   getEntryActiveMinutes(overnightStart, "2026-09-01"));

// 창의 start == end 는 폭 0 (예전 단순 비교와 같은 결과)
const zeroWindow: TimeScheduleEntry = { ...overnight, dailyWindow: { start: "09:00", end: "09:00" } };
ok("start == end 는 폭 0", getEntryActiveMinutes(zeroWindow, "2026-09-07") === 0);

// 자정 넘김 편성도 채우기 후보가 된다
const overnightOnly = resolveActivePlaylistIds([overnight], [100], at("2026-09-07T23:30:00"));
ok("자정넘김 편성 재생", overnightOnly.playlistIds.join() === "100" && overnightOnly.reason === "scheduled",
   overnightOnly);
const overnightFiller = resolveActivePlaylistIds([overnight], [100], at("2026-09-07T12:00:00"));
ok("창 밖이면 채우기로 잡힌다", overnightFiller.reason === "filler", overnightFiller);

// ── 7) 하루 경계는 기기 로컬(KST) 기준 ────────────────────────
// toISOString() 을 쓰면 하루가 KST 09:00 에 바뀌어, 로그 상한과 자동 재시작
// 상한 카운터가 오전에 리셋된다.
// 실행 타임존에 의존하지 않도록, "로컬 벽시계와 일치한다"는 불변식으로 확인한다.
function localWallClockDate(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

for (const instant of [
  at("2026-09-07T02:00:00"),
  at("2026-09-07T23:30:00"),
  at("2026-01-01T00:00:00"),
  at("2026-12-31T23:59:00"),
]) {
  ok(
    `로컬 벽시계와 일치 (${instant.toISOString()})`,
    formatLocalDate(instant) === localWallClockDate(instant),
    { formatted: formatLocalDate(instant), wall: localWallClockDate(instant) },
  );
}

// UTC+9 에서 실행할 때만: 새벽 2시가 UTC 기준으로는 전날이라는 것 —
// 예전 toISOString 방식이 하루를 KST 09:00 에 넘기던 원인.
if (-at("2026-09-07T02:00:00").getTimezoneOffset() === 540) {
  const earlyMorning = at("2026-09-07T02:00:00");
  ok("KST 02:00 → 로컬은 09-07", formatLocalDate(earlyMorning) === "2026-09-07");
  ok("KST 02:00 → UTC 는 09-06 (예전 버그)",
     earlyMorning.toISOString().slice(0, 10) === "2026-09-06");
}

// ── 8) 꺼둔 편성 되살리기 (fallback) ─────────────────────────
//
// 선생님이 캠토를 끄고 자기 콘텐츠에 기간을 걸면, 그 기간이 지난 뒤 틀 것이
// 하나도 없어진다. 예전에는 empty 가 되어 **만료된 콘텐츠가 계속 나갔다.**
// 지금은 꺼둔 캠토를 되살린다. "끄기"는 "다른 것이 나가는 동안만 끈다"는 뜻이다.

const 캠토 = 100;
const 자체 = 200;

// 어드민(odige)이 캠토를 끌 때 만드는 stub 과 선생님의 기간 편성.
const 선생님설정: TimeScheduleEntry[] = [
  { id: "stub", playlistId: 캠토, startAt: "2000-01-01T00:00", endAt: "2099-12-31T23:59",
    dailyWindow: null, weekdays: null, enabled: false },
  { id: "mine", playlistId: 자체, startAt: "2026-09-11T09:00", endAt: "2026-09-18T18:00",
    dailyWindow: null, weekdays: null, enabled: true },
];
const 배정 = [캠토, 자체];

const 기간안 = resolveActivePlaylistIds(선생님설정, 배정, at("2026-09-11T12:00:00"));
ok("기간 안: 자체만 (캠토는 꺼짐)",
   기간안.reason === "scheduled" && 기간안.playlistIds.join() === String(자체), 기간안);

// ★ 같은 날 기간 밖에도 캠토가 돌아와야 한다.
//
// 실기기에서 틀린 것이 드러난 지점이다. 예전에는 채우기가 먼저라서, 선생님이
// 이미지 하나에 09:00~10:00 을 걸면 그날 편성이 그것뿐이라 "그날 가장 긴
// 편성"(60분)으로 채우기 담당이 되어 **하루 종일 그 이미지가 나갔다.**
const 같은날밖 = resolveActivePlaylistIds(선생님설정, 배정, at("2026-09-18T20:00:00"));
ok("종료 당일 기간 밖: 되살린 캠토",
   같은날밖.reason === "fallback" && 같은날밖.playlistIds.join() === String(캠토), 같은날밖);

// 실기기에서 나온 그 설정 그대로 (이미지 1개, 09:00~10:00)
const 실기기: TimeScheduleEntry[] = [
  { id: "stub", playlistId: 캠토, startAt: "2000-01-01T00:00", endAt: "2099-12-31T23:59",
    dailyWindow: null, weekdays: null, enabled: false },
  { id: "img", playlistId: 자체, startAt: "2026-09-14T09:00", endAt: "2026-09-14T10:00",
    dailyWindow: null, weekdays: null, enabled: true },
];
ok("실기기 케이스 09:30 — 이미지",
   resolveActivePlaylistIds(실기기, 배정, at("2026-09-14T09:30:00")).playlistIds.join() === String(자체));
ok("실기기 케이스 10:01 — 캠토가 돌아온다",
   resolveActivePlaylistIds(실기기, 배정, at("2026-09-14T10:01:00")).playlistIds.join() === String(캠토));
ok("실기기 케이스 15:00 — 캠토",
   resolveActivePlaylistIds(실기기, 배정, at("2026-09-14T15:00:00")).playlistIds.join() === String(캠토));

// ★ 기간이 완전히 지난 뒤 — 꺼둔 캠토가 돌아와야 한다.
const 기간후 = resolveActivePlaylistIds(선생님설정, 배정, at("2026-09-25T10:00:00"));
ok("기간 종료 후: 꺼둔 캠토가 되살아난다",
   기간후.reason === "fallback" && 기간후.playlistIds.join() === String(캠토), 기간후);

// 켜져 있는 편성이 **지금 활성**이면 그쪽이 먼저다.
const 둘다편성: TimeScheduleEntry[] = [
  { id: "off", playlistId: 캠토, startAt: "2000-01-01T00:00", endAt: "2099-12-31T23:59",
    dailyWindow: null, weekdays: null, enabled: false },
  { id: "on", playlistId: 자체, startAt: "2026-09-01T00:00", endAt: "2026-12-31T00:00",
    dailyWindow: { start: "09:00", end: "12:00" }, weekdays: null, enabled: true },
];
ok("창 안이면 켜진 편성이 나온다",
   resolveActivePlaylistIds(둘다편성, 배정, at("2026-09-25T10:00:00")).playlistIds.join() === String(자체));

// 창 밖이면 채우기보다 되살리기가 먼저다.
const 창밖 = resolveActivePlaylistIds(둘다편성, 배정, at("2026-09-25T20:00:00"));
ok("창 밖: 채우기보다 되살리기가 먼저",
   창밖.reason === "fallback" && 창밖.playlistIds.join() === String(캠토), 창밖);

// 꺼둔 편성이 **없으면** 예전처럼 채우기가 동작해야 한다(TV 를 비워두지 않기).
const 꺼진것없음: TimeScheduleEntry[] = [
  { id: "on", playlistId: 자체, startAt: "2026-09-01T00:00", endAt: "2026-12-31T00:00",
    dailyWindow: { start: "09:00", end: "12:00" }, weekdays: null, enabled: true },
];
const 채우기유지 = resolveActivePlaylistIds(꺼진것없음, [자체], at("2026-09-25T20:00:00"));
ok("꺼둔 것이 없으면 채우기는 그대로 동작",
   채우기유지.reason === "filler" && 채우기유지.playlistIds.join() === String(자체), 채우기유지);

// 지난달에 끝난 편성을 끈 경우는 되살리지 않는다 — enabled 만 무시하고
// 구간은 그대로 본다.
const 지난편성: TimeScheduleEntry[] = [
  { id: "old", playlistId: 캠토, startAt: "2026-08-01T00:00", endAt: "2026-08-31T00:00",
    dailyWindow: null, weekdays: null, enabled: false },
];
const 지난것 = resolveActivePlaylistIds(지난편성, [캠토], at("2026-09-25T10:00:00"));
ok("구간이 지난 꺼진 편성은 되살리지 않는다",
   지난것.reason === "empty" && 지난것.playlistIds.length === 0, 지난것);

// 요일·시간대도 그대로 본다.
const 요일제한: TimeScheduleEntry[] = [
  { id: "mon", playlistId: 캠토, startAt: "2026-09-01T00:00", endAt: "2026-12-31T00:00",
    dailyWindow: null, weekdays: [1], enabled: false },
];
// 2026-09-25 는 금요일(5)
ok("꺼진 편성의 요일 제한도 지킨다",
   resolveActivePlaylistIds(요일제한, [캠토], at("2026-09-25T10:00:00")).reason === "empty");
// 2026-09-28 은 월요일(1)
ok("요일이 맞으면 되살린다",
   resolveActivePlaylistIds(요일제한, [캠토], at("2026-09-28T10:00:00")).reason === "fallback");

// 꺼진 편성이 여러 개면 전부 되살린다(겹침은 이어붙여 순환하는 규칙과 같다).
const 둘다꺼짐: TimeScheduleEntry[] = [
  { id: "a", playlistId: 캠토, startAt: "2000-01-01T00:00", endAt: "2099-12-31T23:59",
    dailyWindow: null, weekdays: null, enabled: false },
  { id: "b", playlistId: 자체, startAt: "2000-01-01T00:00", endAt: "2099-12-31T23:59",
    dailyWindow: null, weekdays: null, enabled: false },
];
const 모두되살림 = resolveActivePlaylistIds(둘다꺼짐, 배정, at("2026-09-25T10:00:00"));
ok("꺼진 편성이 여러 개면 전부 되살린다",
   모두되살림.reason === "fallback" &&
   [...모두되살림.playlistIds].sort().join() === `${캠토},${자체}`, 모두되살림);

// ⑧ 실기기에 한 번도 안 올라간 코드에서 나온 것들 (2026-09-14 점검)
{
  const bad: ScheduleInvalidEntry[] = [];
  const parseOne = (raw: unknown) => {
    bad.length = 0;
    return parseScheduleEntries({ entries: [raw] }, (e) => bad.push(e));
  };

  const base = {
    id: "x",
    playlistId: 1,
    startAt: "2026-01-01T00:00",
    endAt: "2026-12-31T23:59",
    dailyWindow: null,
    weekdays: null,
    enabled: true,
  };

  // weekdays 가 배열이 아니면 **조용히 "매일"이 되던 것**
  for (const value of ["1,2,3", 5, { 0: 1 }, true]) {
    const out = parseOne({ ...base, weekdays: value });
    ok(
      `weekdays 가 배열이 아니면 버린다 (${JSON.stringify(value)})`,
      out.length === 0 && bad[0]?.reason === "BAD_WEEKDAYS",
      { out, bad },
    );
  }

  // 배열은 그대로 통과해야 한다 (회귀 방지)
  {
    const out = parseOne({ ...base, weekdays: [1, 3, 5] });
    ok("정상 요일 배열은 통과한다", out.length === 1 && bad.length === 0);
  }
  {
    const out = parseOne({ ...base, weekdays: [] });
    ok("빈 요일 배열은 제한 없음으로 통과한다", out.length === 1 && out[0].weekdays?.length === 0);
  }
  {
    const out = parseOne({ ...base, weekdays: null });
    ok("weekdays null 은 통과한다", out.length === 1 && out[0].weekdays === null);
  }

  // dailyWindow start == end 는 길이 0 이라 영영 안 나온다 -> 버린다
  {
    const out = parseOne({
      ...base,
      dailyWindow: { start: "09:00", end: "09:00" },
    });
    ok(
      "dailyWindow 시작=끝 은 버린다",
      out.length === 0 && bad[0]?.reason === "BAD_DAILY_WINDOW",
      { out, bad },
    );
  }

  // 자정 넘김(start > end)은 계속 지원해야 한다
  {
    const out = parseOne({
      ...base,
      dailyWindow: { start: "22:00", end: "02:00" },
    });
    ok("자정 넘김은 그대로 통과한다", out.length === 1 && bad.length === 0);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
