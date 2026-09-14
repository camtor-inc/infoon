import { doc, onSnapshot } from "firebase/firestore";

import { db, sendDeviceLog } from "./firebaseLogger";
import { getCachedTimeSchedule, saveCachedTimeSchedule } from "./storage";
import {
  ScheduleInvalidEntry,
  TimeScheduleEntry,
  parseScheduleEntries,
} from "./timeSchedule";

/**
 * 편성표 구독.
 *
 * 앱은 camtor-server 를 거치지 않고 **Firestore 를 직접 읽습니다.**
 *   - 이미 Firebase SDK 와 자격증명을 갖고 있어 새 인증이 필요 없다
 *   - onSnapshot 이라 어드민이 편성을 바꾸면 즉시 반영된다(Pusher 불필요)
 *   - SDK 가 재연결·오프라인을 알아서 한다. 무인 40대에 새 HTTP 의존성을
 *     늘리지 않는다
 *
 * 쓰기는 하지 않습니다. Firestore 규칙도 이 컬렉션을 write:false 로 막아 두었고,
 * 유일한 쓰기 경로는 camtor-server(Admin SDK)입니다.
 */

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

export function subscribeTimeSchedule(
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
