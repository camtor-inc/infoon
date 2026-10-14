/**
 * Pusher 중복 수신 거르기 자가 점검.
 *
 *   npx tsx scripts/pusher-dedupe-check.ts
 *
 * PlayerScreen 의 isDuplicateEvent 와 **같은 규칙**을 여기에 옮겨 검증한다.
 * (그 함수는 Pusher 셋업 이펙트 안의 클로저라 밖에서 부를 수 없다.
 *  규칙이 바뀌면 양쪽을 같이 고쳐야 한다.)
 *
 * 지켜야 하는 것:
 *   - 같은 명령이 두 번 와도 한 번만 처리한다 (실기기 #331 에서 나온 증상)
 *   - 버튼을 두 번 누른 것(requestedAt 이 다름)은 두 번 처리한다
 *   - requestedAt 이 없으면 거르지 않는다 (거를 근거가 없다)
 *   - 오래된 기록은 버린다
 */
const PUSHER_DEDUPE_MAX_KEYS = 40;
const PUSHER_DEDUPE_TTL = 60 * 1000;

type Ev = { channelName: string; eventName: string };

function makeFilter(now: () => number) {
  const handled = new Map<string, number>();

  return (event: Ev, data: unknown) => {
    const requestedAt =
      data && typeof data === "object"
        ? (data as { requestedAt?: unknown }).requestedAt
        : undefined;

    if (typeof requestedAt !== "number") return false;

    const key = `${event.channelName}:${event.eventName}:${requestedAt}`;
    const t = now();

    for (const [oldKey, at] of handled) {
      if (t - at > PUSHER_DEDUPE_TTL) handled.delete(oldKey);
    }

    if (handled.has(key)) return true;

    handled.set(key, t);

    while (handled.size > PUSHER_DEDUPE_MAX_KEYS) {
      const oldest = handled.keys().next().value;
      if (oldest === undefined) break;
      handled.delete(oldest);
    }

    return false;
  };
}

let pass = 0;
let fail = 0;
const ok = (n: string, c: boolean, x?: unknown) => {
  c ? pass++ : (fail++, console.log("FAIL:", n, x ?? ""));
};

const NATIVE: Ev = { channelName: "tv-native-331", eventName: "read-schedule" };
const CONTROL: Ev = { channelName: "tv-control-331", eventName: "status_request" };

// ① 실기기에서 본 그대로 — 같은 requestedAt 으로 두 번
{
  let t = 1_000_000;
  const dup = makeFilter(() => t);
  const d = { deviceId: "331", requestedAt: 1791958654952, source: "admin_device_detail_modal" };

  ok("첫 번째는 처리한다", dup(NATIVE, d) === false);
  t += 34; // 실기기 간격은 34ms 였다
  ok("두 번째는 거른다", dup(NATIVE, d) === true);
  t += 34;
  ok("세 번째도 거른다", dup(NATIVE, d) === true);
}

// ② 버튼을 다시 누른 것은 막으면 안 된다
{
  let t = 1_000_000;
  const dup = makeFilter(() => t);

  ok("1회차", dup(NATIVE, { requestedAt: 100 }) === false);
  t += 2_000;
  ok("다시 누르면 처리한다", dup(NATIVE, { requestedAt: 200 }) === false);
  t += 30;
  ok("그 중복은 거른다", dup(NATIVE, { requestedAt: 200 }) === true);
}

// ③ 채널·이벤트가 다르면 별개다
{
  let t = 1_000_000;
  const dup = makeFilter(() => t);

  ok("native 처리", dup(NATIVE, { requestedAt: 777 }) === false);
  ok("같은 시각이라도 다른 채널은 별개", dup(CONTROL, { requestedAt: 777 }) === false);
  ok("다른 이벤트도 별개",
     dup({ channelName: "tv-control-331", eventName: "refresh" }, { requestedAt: 777 }) === false);
}

// ④ requestedAt 이 없으면 거르지 않는다
{
  const dup = makeFilter(() => 1_000_000);

  ok("requestedAt 없음 — 1회차", dup(NATIVE, {}) === false);
  ok("requestedAt 없음 — 2회차도 처리", dup(NATIVE, {}) === false);
  ok("data 가 null 이어도 처리", dup(NATIVE, null) === false);
  ok("requestedAt 이 문자열이면 처리", dup(NATIVE, { requestedAt: "100" }) === false);
}

// ⑤ TTL 이 지나면 다시 처리한다 (무인 기기가 며칠 켜져 있어도 메모리가 안 는다)
{
  let t = 1_000_000;
  const dup = makeFilter(() => t);

  ok("1회차", dup(NATIVE, { requestedAt: 55 }) === false);
  t += PUSHER_DEDUPE_TTL + 1;
  ok("TTL 지나면 다시 처리", dup(NATIVE, { requestedAt: 55 }) === false);
}

// ⑥ 기억하는 개수에 상한이 있다
{
  let t = 1_000_000;
  const dup = makeFilter(() => t);

  for (let i = 0; i < PUSHER_DEDUPE_MAX_KEYS + 10; i += 1) {
    dup(NATIVE, { requestedAt: i });
    t += 1;
  }

  ok("가장 오래된 것은 잊는다", dup(NATIVE, { requestedAt: 0 }) === false);
  ok("최근 것은 아직 기억한다",
     dup(NATIVE, { requestedAt: PUSHER_DEDUPE_MAX_KEYS + 9 }) === true);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
