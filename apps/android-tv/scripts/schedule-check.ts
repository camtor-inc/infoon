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
import { resolveActivePlaylistIds, TimeScheduleEntry } from "../src/lib/timeSchedule";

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

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
