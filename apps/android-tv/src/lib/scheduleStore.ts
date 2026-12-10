import { doc, onSnapshot } from "firebase/firestore";

import { fetchJson } from "./apiClient";
import { db, sendDeviceLog } from "./firebaseLogger";
import {
  getCachedTimeSchedule,
  getSavedAuth,
  saveCachedTimeSchedule,
} from "./storage";
import {
  ScheduleInvalidEntry,
  TimeScheduleEntry,
  parseScheduleEntries,
} from "./timeSchedule";

/**
 * 편성표 구독.
 *
 * ── 어디서 읽는가 (A4, 2026-12-07) ──────────────────────────────
 * 예전에는 Firestore 를 직접 구독(onSnapshot)했습니다. Firestore 를 빼기 위해
 * 이제 **우리 서버에서 읽습니다.**
 *   GET /digital_board/devices/{id}/time-schedule   (학교 계정 토큰)
 * 응답의 data 는 Firestore 문서와 같은 모양이라 해석 코드는 그대로입니다.
 *
 * 언제 읽는가
 *   - 구독을 시작할 때(부팅) 한 번
 *   - 10분마다(+최대 1분 흩뿌림). 삼성 TV 앱과 같은 주기입니다
 *   - Pusher refresh 를 받았을 때 바로(refreshTimeScheduleNow).
 *     어드민은 편성을 저장하면 refresh 를 보냅니다(usePlaylistSchedule.ts).
 *     그래서 실시간 구독이 아니어도 저장 직후 반영됩니다
 *
 * 실패하면 **지금 갖고 있는 편성을 그대로 씁니다.** 빈 편성으로 바꾸지 않습니다.
 * 30초부터 두 배씩 늘려 10분까지 기다렸다가 다시 읽습니다.
 *
 * 되돌리기: SCHEDULE_SOURCE 를 "firestore" 로 바꿔 OTA 하면 예전 구독으로
 * 돌아갑니다. Firestore 를 완전히 끌 때(A4 마지막 단계) 그 경로를 지웁니다.
 *
 * 쓰기는 하지 않습니다. 유일한 쓰기 경로는 camtor-server 입니다.
 */
export const SCHEDULE_SOURCE: "server" | "firestore" = "server";

const COLLECTION = "infoon_time_schedules";

export type ScheduleSnapshot = {
  entries: TimeScheduleEntry[];
  /** 캐시에서 복원한 값인지 (네트워크가 아직 안 붙은 상태) */
  fromCache: boolean;
  updatedAt: string | null;
};

/** 구독이 끊겼을 때 다시 붙기까지의 대기 시간(지수 증가) */
const RESUBSCRIBE_BASE_DELAY = 30_000;
const RESUBSCRIBE_MAX_DELAY = 10 * 60_000;

/** 서버에서 읽는 주기 */
const SERVER_POLL_INTERVAL = 10 * 60_000;
/** 40여 대가 같은 순간에 몰리지 않도록 */
const SERVER_POLL_JITTER = 60_000;

/** 지금 살아 있는 서버 구독의 "바로 다시 읽기". 구독이 없으면 null */
let activeServerRefresh: ((reason: string) => void) | null = null;

/**
 * 편성을 지금 다시 읽습니다. Pusher refresh 에서 부릅니다.
 * Firestore 구독 중이면 할 일이 없습니다(이미 실시간).
 */
export function refreshTimeScheduleNow(reason = "manual") {
  activeServerRefresh?.(reason);
}

/** 디스크 캐시를 먼저 올린다. 이미 최신을 받았으면 건너뛴다. */
function restoreCachedSchedule(
  deviceId: string,
  onChange: (snapshot: ScheduleSnapshot) => void,
  shouldSkip: () => boolean,
) {
  void (async () => {
    const cached = await getCachedTimeSchedule();

    if (shouldSkip() || !cached) return;
    if (String(cached?.deviceId ?? deviceId) !== String(deviceId)) return;

    onChange({
      entries: parseScheduleEntries(cached),
      fromCache: true,
      updatedAt: cached?.updatedAt ?? null,
    });
  })();
}

/**
 * 받은 편성 문서를 해석해 넘기고, 서버에서 온 것이면 디스크 캐시에 남긴다.
 *
 * 형식이 어긋난 항목은 parseScheduleEntries 가 버린다. 버린 사실은 반드시
 * 어드민에서 보이게 남긴다. 문서 1건당 로그 1건으로 묶는다(항목마다 보내면
 * 60초 스로틀에 첫 건만 남고 나머지는 사라진다).
 */
function deliverScheduleDoc(
  deviceId: string,
  data: any,
  isFromCache: boolean,
  onChange: (snapshot: ScheduleSnapshot) => void,
) {
  const invalidEntries: ScheduleInvalidEntry[] = [];

  const entries = parseScheduleEntries(data, (invalid) => {
    invalidEntries.push(invalid);
  });

  // 서버가 읽지 못해 건너뛴 항목(GET 응답의 skipped). Firestore 문서에는 없다.
  const serverSkipped = Array.isArray(data?.skipped) ? data.skipped : [];

  if (invalidEntries.length > 0 || serverSkipped.length > 0) {
    console.log("[SCHEDULE] invalid entries dropped:", {
      invalidEntries,
      serverSkipped,
    });

    void sendDeviceLog({
      deviceId,
      eventType: "SCHEDULE_INVALID_ENTRY",
      level: "warn",
      message: `편성 ${invalidEntries.length + serverSkipped.length}건을 형식 문제로 버렸습니다`,
      payload: {
        droppedCount: invalidEntries.length,
        serverSkippedCount: serverSkipped.length,
        keptCount: entries.length,
        // 로그 문서가 커지지 않도록 앞쪽만 남긴다.
        dropped: invalidEntries.slice(0, 10),
        serverSkipped: serverSkipped.slice(0, 10),
      },
    });
  }

  onChange({
    entries,
    fromCache: isFromCache,
    updatedAt: data?.updatedAt ?? null,
  });

  // 캐시에서 온 스냅샷으로는 디스크 캐시를 건드리지 않는다.
  // 문서가 없는 캐시 스냅샷이 멀쩡한 캐시를 빈 값으로 덮어썼다.
  if (!isFromCache) {
    void saveCachedTimeSchedule({
      deviceId: String(deviceId),
      entries,
      updatedAt: data?.updatedAt ?? null,
    });
  }
}

export function subscribeTimeSchedule(
  deviceId: string,
  onChange: (snapshot: ScheduleSnapshot) => void,
) {
  if (SCHEDULE_SOURCE === "firestore") {
    return subscribeFirestore(deviceId, onChange);
  }
  return subscribeServer(deviceId, onChange);
}

/**
 * 서버에서 읽는 구독 (A4).
 *
 * 같은 내용이면 onChange·캐시 쓰기를 하지 않는다. 10분마다 똑같은 편성으로
 * 디스크를 쓰지 않기 위해서다. 판정은 30초마다 ref 를 읽으므로 영향이 없다.
 */
function subscribeServer(
  deviceId: string,
  onChange: (snapshot: ScheduleSnapshot) => void,
) {
  let disposed = false;
  let serverDelivered = false;
  let lastKey: string | null = null;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let rerunRequested = false;
  let failures = 0;

  restoreCachedSchedule(deviceId, onChange, () => disposed || serverDelivered);

  const schedule = (delay: number) => {
    if (disposed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void run();
    }, delay);
  };

  const run = async () => {
    if (disposed) return;

    inFlight = true;
    let nextDelay =
      SERVER_POLL_INTERVAL + Math.floor(Math.random() * SERVER_POLL_JITTER);

    try {
      const { token } = await getSavedAuth();
      if (!token) throw new Error("NO_TOKEN");

      const res = await fetchJson<any>(
        `/digital_board/devices/${encodeURIComponent(deviceId)}/time-schedule`,
        token,
      );

      if (disposed) return;

      // success_response 모양: { success, message, data }
      const data = res?.data;

      // 모양이 이상하면 "편성 없음"으로 읽지 않는다. 실패로 보고 갖고 있던 것을 쓴다.
      if (!data || typeof data !== "object" || !Array.isArray(data.entries)) {
        throw new Error("BAD_RESPONSE");
      }

      failures = 0;

      // 부팅 후 처음 받았을 때 한 번만 남긴다. 서버 읽기가 실제로 도는지
      // 확인할 유일한 신호다(성공은 평소에 로그를 남기지 않는다).
      if (!serverDelivered) {
        void sendDeviceLog({
          deviceId,
          eventType: "SCHEDULE_SERVER_LOADED",
          level: "info",
          message: "편성표를 서버에서 받았습니다",
          payload: {
            entries: data.entries.length,
            updatedAt: data.updatedAt ?? null,
          },
        });
      }
      serverDelivered = true;

      const key = JSON.stringify([data.updatedAt ?? null, data.entries]);
      if (key !== lastKey) {
        lastKey = key;
        deliverScheduleDoc(deviceId, data, false, onChange);
      }
    } catch (error) {
      failures += 1;
      nextDelay = Math.min(
        RESUBSCRIBE_BASE_DELAY * 2 ** (failures - 1),
        SERVER_POLL_INTERVAL,
      );

      console.log("[SCHEDULE] fetch failed:", error);

      // 부팅 직후 첫 시도는 망이 아직 안 붙어 실패하는 일이 흔하다(12/10 대조:
      // 실패 25건 중 23건이 30초 뒤 재시도에서 바로 받음). 그건 남기지 않고,
      // **재시도까지 실패하면** 남긴다. 그 뒤로는 대략 한 시간에 한 번.
      if (failures === 2 || failures % 6 === 0) {
        void sendDeviceLog({
          deviceId,
          eventType: "SCHEDULE_FETCH_FAILED",
          level: "warn",
          message: "편성표를 서버에서 읽지 못했습니다(갖고 있던 편성으로 계속)",
          payload: { failures, error: String(error) },
        });
      }
    } finally {
      inFlight = false;

      if (!disposed) {
        if (rerunRequested) {
          rerunRequested = false;
          schedule(0);
        } else {
          schedule(nextDelay);
        }
      }
    }
  };

  const refresh = (reason: string) => {
    if (disposed) return;
    console.log("[SCHEDULE] refresh requested:", reason);

    // 읽는 중이면 끝난 뒤 한 번 더. 저장 직후의 refresh 가 진행 중인 요청보다
    // 먼저 도착해 옛 값을 받는 경우를 막는다.
    if (inFlight) {
      rerunRequested = true;
      return;
    }
    schedule(0);
  };

  activeServerRefresh = refresh;
  schedule(0);

  return () => {
    disposed = true;
    if (timer) clearTimeout(timer);
    if (activeServerRefresh === refresh) activeServerRefresh = null;
  };
}

/** 예전 경로. SCHEDULE_SOURCE = "firestore" 일 때만 쓴다. */
function subscribeFirestore(
  deviceId: string,
  onChange: (snapshot: ScheduleSnapshot) => void,
) {
  let disposed = false;

  // 서버(또는 SDK 캐시)에서 한 번이라도 받았는지.
  // 이게 없으면 뒤늦게 끝난 AsyncStorage 읽기가 **더 오래된 편성표로 덮어쓴다.**
  let serverDelivered = false;

  let unsubscribe: (() => void) | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryCount = 0;

  // 부팅 직후·오프라인에서도 판정이 돌아가도록 캐시를 먼저 올린다.
  void (async () => {
    const cached = await getCachedTimeSchedule();

    if (disposed || !cached) return;
    if (serverDelivered) return; // 이미 최신을 받았으면 캐시로 되돌리지 않는다
    if (String(cached?.deviceId ?? deviceId) !== String(deviceId)) return;

    onChange({
      entries: parseScheduleEntries(cached),
      fromCache: true,
      updatedAt: cached?.updatedAt ?? null,
    });
  })();

  const connect = () => {
    if (disposed) return;

    // 이전 리스너를 반드시 끊고 새로 붙인다.
    //
    // Firestore 는 비복구성 오류에서 리스너를 스스로 종료하므로 대개는
    // 무해하지만, 종료되지 않는 오류가 섞이면 리스너가 쌓이고 onChange 가
    // 중복 호출된다(편성 ref 중복 대입, 캐시 중복 쓰기).
    unsubscribe?.();
    unsubscribe = null;

    unsubscribe = onSnapshot(
    doc(db, COLLECTION, String(deviceId)),
    (snapshot) => {
      if (disposed) return;

      // 서버에서 온 것인지 로컬 캐시에서 온 것인지 구분한다.
      //
      // 부팅 직후 네트워크가 늦게 붙으면 Firestore 는 온라인 대기 시간이
      // 지난 뒤 **캐시 기준 스냅샷을 강제로 한 번 올린다.** 메모리 캐시라
      // 그 값은 비어 있다. 예전에는 그걸 서버 응답으로 취급해서
      //   1) AsyncStorage 복원 경로를 막고(serverDelivered = true)
      //   2) 편성이 없는 것으로 판정하고
      //   3) **멀쩡하던 디스크 캐시를 빈 값으로 덮어썼다.**
      // 1·2 는 붙으면 30초 안에 회복되지만 3 은 회복되지 않는다. 다음
      // 오프라인 부팅에서 복원할 것이 아예 없어진다.
      const isFromCache = snapshot.metadata?.fromCache === true;

      if (!isFromCache) {
        serverDelivered = true;
      }

      retryCount = 0;

      const data = snapshot.exists() ? snapshot.data() : null;

      // 문서가 없는 것은 오류가 아니다. "편성을 아직 만들지 않은 기기"이고,
      // 그 기기는 배정된 것을 계속 재생하면 된다.
      //
      // 형식이 어긋난 항목은 parseScheduleEntries 가 버린다. 어드민(odige)이
      // 다른 저장소라서 형식이 틀어져도 알 방법이 없었으므로, 버린 사실은
      // 반드시 어드민에서 보이게 남긴다. 스냅샷 1건당 로그 1건으로 묶는다
      // (항목마다 보내면 60초 스로틀에 첫 건만 남고 나머지는 사라진다).
      const invalidEntries: ScheduleInvalidEntry[] = [];

      const entries = parseScheduleEntries(data, (invalid) => {
        invalidEntries.push(invalid);
      });

      if (invalidEntries.length > 0) {
        console.log("[SCHEDULE] invalid entries dropped:", invalidEntries);

        void sendDeviceLog({
          deviceId,
          eventType: "SCHEDULE_INVALID_ENTRY",
          level: "warn",
          message: `편성 ${invalidEntries.length}건을 형식 문제로 버렸습니다`,
          payload: {
            droppedCount: invalidEntries.length,
            keptCount: entries.length,
            // 로그 문서가 커지지 않도록 앞쪽만 남긴다. 같은 원인이 반복되는
            // 경우가 대부분이라 이유를 짚는 데는 충분하다.
            dropped: invalidEntries.slice(0, 10),
          },
        });
      }

      onChange({
        entries,
        fromCache: isFromCache,
        updatedAt: (data as any)?.updatedAt ?? null,
      });

      // 캐시에서 온 스냅샷으로는 디스크 캐시를 건드리지 않는다.
      // 문서가 없는 캐시 스냅샷이 멀쩡한 캐시를 빈 값으로 덮어썼다.
      if (!isFromCache) {
        void saveCachedTimeSchedule({
          deviceId: String(deviceId),
          entries,
          updatedAt: (data as any)?.updatedAt ?? null,
        });
      }
    },
    (error) => {
      // 구독이 실패해도 재생에는 영향이 없어야 한다. 캐시로 계속 간다.
      //
      // 다만 Firestore 는 비복구성 오류에서 리스너를 **영구 종료**한다.
      // 24시간 재시작 없이 도는 기기에서 조용히 죽어 있으면, 나중에 재생을
      // 편성에 맡기는 단계에서 그대로 사고가 된다. 백오프로 다시 붙는다.
      console.log("[SCHEDULE] subscribe failed:", error);

      void sendDeviceLog({
        deviceId,
        eventType: "SCHEDULE_SUBSCRIBE_FAILED",
        level: "warn",
        message: "편성표 구독이 끊겼습니다",
        payload: { retryCount, error: String(error) },
      });

      if (disposed) return;

      const delay = Math.min(
        RESUBSCRIBE_BASE_DELAY * 2 ** retryCount,
        RESUBSCRIBE_MAX_DELAY,
      );

      retryCount += 1;
      retryTimer = setTimeout(connect, delay);
    },
    );
  };

  connect();

  return () => {
    disposed = true;
    if (retryTimer) clearTimeout(retryTimer);
    unsubscribe?.();
  };
}
