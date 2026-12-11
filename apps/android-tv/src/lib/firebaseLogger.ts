import { initializeApp, getApps } from "firebase/app";
import { getFirestore, serverTimestamp, doc, setDoc } from "firebase/firestore";

import { withTimeout } from "./apiClient";
import { enqueueServerLog, postServerStatus } from "./serverTelemetry";
import { formatLocalDate } from "./timeSchedule";

/**
 * Firestore 쓰기 한 번을 기다리는 한계 시간.
 *
 * setDoc 의 프라미스는 **서버 ack 가 와야** resolve 된다. 랜선은 살아
 * 있는데 firestore.googleapis.com 만 막힌 학교(방화벽·유해차단·프록시)에서는
 * 이 프라미스가 영원히 pending 이 된다. 예외가 아니라 "끝나지 않는 await"
 * 라 try/catch 로도 잡히지 않는다.
 *
 * 그 상태에서 reloadAppSafely 의 첫 줄이 `await sendDeviceLog(...)` 였기
 * 때문에, **자동 재시작이 아예 실행되지 않고 그 프로세스에서 영구
 * 비활성화**됐다(finally 가 안 돌아 isAutoReloadingRef 가 true 로 굳는다).
 * 로그 한 줄 때문에 복구가 멈추는 구조였다.
 */
const FIRESTORE_WRITE_TIMEOUT = 5000;

const firebaseConfig = {
  apiKey: "AIzaSyDoKXJokKhiY5x-3zFoHFo8c4ISadFPQCE",
  authDomain: "infoon-tv-monitoring.firebaseapp.com",
  projectId: "infoon-tv-monitoring",
  storageBucket: "infoon-tv-monitoring.firebasestorage.app",
  messagingSenderId: "1029778669951",
  appId: "1:1029778669951:web:757a13e0c97d9d533bda4a",
  measurementId: "G-4VMTX8G10Z",
};

const app = getApps().length ? getApps()[0] : initializeApp(firebaseConfig);
const db = getFirestore(app);

// 편성표 구독(scheduleStore.ts)은 SCHEDULE_SOURCE = "firestore" 일 때만 이 인스턴스를 쓴다(A4 이후 기본은 서버).
export { db };

const DEVICE_LOGS_COLLECTION = "infoon_tv_logs";
const DEVICE_STATUS_COLLECTION = "infoon_tv_status";

const lastSentMap: Record<string, number> = {};

type LogLevel = "info" | "warn" | "error";

/**
 * Firestore 에도 쓰는가 — **A3-2 의 스위치** (2026-12-07).
 *
 * A3-1 은 Firestore 와 우리 서버 양쪽에 보냅니다(이중 전송). 서버 쪽이
 * 확인되면 이것을 false 로 바꿔 OTA 합니다. 그러면
 *
 *   1. Firestore 에 상태·로그를 쓰지 않습니다(쓰기 한도 문제가 사라짐)
 *   2. 아래 상한이 **서버용으로 커집니다.** 상한이 낮았던 이유는 Firestore
 *      무료 한도(쓰기 2만/일)였습니다. 서버는 기기당 하루 5,000건까지 받고,
 *      더 자세한 로그가 원래 목적입니다
 *
 * **2026-12-11 false 로 바꿈.** 선행 조건: A3-1 대조(직접 전송 확인), 어드민
 * 기기 상세 창을 서버로(Firestore 직접 읽기 없음), 상태 재전송(serverTelemetry),
 * 로그 대기열 디스크 보관. 되돌리려면 true 로 바꿔 OTA 하면 됩니다.
 *
 * 옛 빌드 기기는 계속 Firestore 에 쓰므로 다리(A2)는 그대로 둡니다.
 */
export const FIRESTORE_TELEMETRY_ENABLED = false;

const LOG_THROTTLE_MS = FIRESTORE_TELEMETRY_ENABLED ? 60_000 : 15_000;

/**
 * 하루 쓰기 상한.
 *
 * 로그는 eventType별 60초 스로틀만 걸려 있어서, 어떤 이벤트가 계속 재발하면
 * 기기 1대가 하루 1,440건까지 쓸 수 있다. 40대면 57,600건이고 Firestore
 * 무료 요금제 상한(쓰기 20,000건/일)을 넘긴다. 상한을 넘기면 그날은 로그뿐
 * 아니라 기기 상태 기록까지 전부 실패해서 운영이 눈이 먼 상태가 된다.
 *
 * 그래서 기기당 하루 총량과 eventType별 총량을 함께 제한한다.
 * (40대 x 400건 = 16,000건으로, 상태 기록 몫을 남겨둔다)
 */
const MAX_LOGS_PER_DAY = FIRESTORE_TELEMETRY_ENABLED ? 300 : 2_000;
const MAX_LOGS_PER_EVENT_TYPE_PER_DAY = FIRESTORE_TELEMETRY_ENABLED ? 40 : 200;

/**
 * error 레벨 전용 상한. 위 총량과 **따로** 셉니다.
 *
 * 예전에는 info·warn·error 가 같은 400건을 나눠 썼습니다. eventType 당 40건
 * 이므로 **10종류만 채워도 총량이 끝납니다.** 그런데 기기가 아플수록 warn 이
 * 먼저 쏟아지고(IMAGE_LOAD_ERROR, VIDEO_START_TIMEOUT, PUSHER_CONNECTION_ERROR
 * …), 그 뒤에 오는 VIDEO_STATUS_ERROR·VIDEO_AUTO_RELOAD 같은 **error 가 조용히
 * 버려졌습니다.** 아플수록 가장 중요한 신호가 먼저 사라지는 구조였습니다.
 *
 * error 는 종류가 6개뿐(허용목록 참고)이라 별도 풀을 줘도 총량이 크게 늘지
 * 않습니다. 기기당 하루 최대 300 + 60 = 360건, 40대면 14,400건입니다.
 */
const MAX_ERROR_LOGS_PER_DAY = FIRESTORE_TELEMETRY_ENABLED ? 60 : 400;

let quotaDayKey = "";
let dailyLogCount = 0;
let dailyErrorCount = 0;
let dailyCountByEventType: Record<string, number> = {};
let quotaWarnedAt = 0;

/**
 * 하루 상한의 기준 날짜.
 *
 * **기기 로컬(KST) 기준이어야 한다.** 예전에는 `toISOString()` 이라 UTC 기준
 * 이었고, 그래서 하루가 KST 09:00 에 바뀌었다. 밤새 로그 상한을 태운 기기는
 * 자정이 지나도 안 풀려 다음 날 오전까지 운영이 눈이 먼 상태로 남았다.
 */
function getDayKey(now: number) {
  return formatLocalDate(new Date(now));
}

/**
 * 상한을 넘지 않았으면 true. 넘겼으면 false 를 돌려주고 호출 측에서 버린다.
 * 날짜가 바뀌면 카운터를 초기화한다.
 */
function consumeLogQuota(eventType: string, level: LogLevel, now: number) {
  const dayKey = getDayKey(now);

  if (dayKey !== quotaDayKey) {
    quotaDayKey = dayKey;
    dailyLogCount = 0;
    dailyErrorCount = 0;
    dailyCountByEventType = {};
    quotaWarnedAt = 0;
  }

  const eventCount = dailyCountByEventType[eventType] || 0;

  // error 는 자기 풀만 봅니다. info·warn 이 총량을 다 태워도 나갑니다.
  if (level === "error") {
    if (
      dailyErrorCount >= MAX_ERROR_LOGS_PER_DAY ||
      eventCount >= MAX_LOGS_PER_EVENT_TYPE_PER_DAY
    ) {
      return false;
    }

    dailyErrorCount += 1;
    dailyCountByEventType[eventType] = eventCount + 1;

    return true;
  }

  if (
    dailyLogCount >= MAX_LOGS_PER_DAY ||
    eventCount >= MAX_LOGS_PER_EVENT_TYPE_PER_DAY
  ) {
    // 상한에 걸렸다는 사실 자체는 하루 한 번만 남긴다(그것도 총량 안에서).
    if (!quotaWarnedAt && dailyLogCount < MAX_LOGS_PER_DAY) {
      quotaWarnedAt = now;
      console.log("[FIREBASE_LOG] daily quota reached:", {
        eventType,
        dailyLogCount,
        eventCount,
      });
    }

    return false;
  }

  dailyLogCount += 1;
  dailyCountByEventType[eventType] = eventCount + 1;

  return true;
}

const ALLOWED_INFO_LOGS = new Set([
  "STATUS_REQUEST_RECEIVED",
  "PUSHER_REFRESH_RECEIVED",

  "QUBER_COMMAND_RECEIVED",
  "QUBER_STATUS_READ",

  "UPDATE_CHECK_REQUESTED",
  "UPDATE_NOT_AVAILABLE",
  "UPDATE_AVAILABLE",
  "UPDATE_FETCHED",

  // 아래 3개는 코드에서 계속 보내고 있었는데 허용목록에 없어서 조용히 버려지고
  // 있었다. 원인 분석에 필요해서 추가한다.
  "PLAYLIST_REFRESH_APPLIED",
  "QUBER_AUTORUN_SETUP",

  // 앱이 백그라운드에서 복귀해 현재 콘텐츠를 다시 재생한 시점.
  "APP_RESUMED",
  // 앱이 백그라운드로 빠진 시점. 무인 기기가 왜 이탈했는지 추적용.
  "APP_BACKGROUNDED",
  // 백그라운드 복귀·네트워크 복구 후 Pusher 재연결 성공.
  "PUSHER_RECONNECTED",

  // 편성 섀도 모드 — 판정만 하고 재생은 바꾸지 않는 단계에서 남기는 기록.
  // "지금 편성대로면 재생 목록이 이렇게 됐을 것"을 실제로 바꾸기 전에 며칠치
  // 데이터로 확인하기 위한 것이다.
  "SCHEDULE_SHADOW",
  // A4: 부팅 후 서버에서 편성을 처음 받았을 때 한 번. 서버 읽기가 도는지 확인용
  "SCHEDULE_SERVER_LOADED",
  // JWT 교체 2단계: 저장된 계정으로 다시 로그인해 새 토큰을 받음
  "TOKEN_REFRESHED",
]);

const ALLOWED_WARN_LOGS = new Set([
  "PLAYLIST_EMPTY",
  "IMAGE_LOAD_ERROR",
  "VIDEO_START_TIMEOUT",
  "PUSHER_SETUP_ERROR",
  "PUSHER_CONNECTION_ERROR",

  "QUBER_COMMAND_FAILED",
  "QUBER_STATUS_READ_FAILED",

  "UPDATE_CHECK_FAILED",

  // 네트워크가 끊긴 동안에는 로그 전송 자체가 불가능하다. 그래서 끊긴 시점을
  // 따로 보내지 않고, 복구된 뒤에 오프라인 지속 시간을 담아 한 번만 보낸다.
  "NETWORK_RECOVERED",

  "VIDEO_AUTO_RELOAD_SKIPPED",

  // 아래 2개도 코드에서 보내고 있었지만 허용목록에 없어 버려지던 것들이다.
  // IMAGE_STUCK_WATCHDOG 은 "화면이 멈췄다"는 증상 자체의 신호라 특히 중요하다.
  "IMAGE_STUCK_WATCHDOG",
  "IMAGE_PREFETCH_FAILED",

  // 영상이 "재생 중"인데 재생 위치가 20초 동안 전진하지 않은 경우.
  // 화면은 마지막 프레임에서 얼어붙고 어드민에는 "재생 중"으로 보고되던
  // 유일한 사각지대였다. (VIDEO_STALL_TIMEOUT 주석 참고)
  "VIDEO_STALLED",

  // 콘텐츠 1개짜리 영상에서 네이티브 loop 가 동작하지 않아 폴백으로 넘어간 경우.
  // 어느 기기가 그런지 식별하기 위해 남긴다.
  "SINGLE_VIDEO_REPLAY",
  "SINGLE_VIDEO_RELOAD",

  // 편성 판정 결과가 지금 재생 중인 목록과 달라지는 순간.
  // 4걸음에서 실제로 재생이 바뀔 지점이라 미리 눈에 띄게 warn 으로 남긴다.
  "SCHEDULE_SHADOW_DIFF",

  // 편성표 구독이 끊긴 경우. Firestore 는 비복구성 오류에서 리스너를 영구
  // 종료하므로, 조용히 죽어 있는 기기를 찾아내려면 이 신호가 필요하다.
  "SCHEDULE_SUBSCRIBE_FAILED",
  // 편성상 지금 틀 것이 없어 직전 재생을 유지한 경우.
  // 이 로그가 없으면 "편성을 잘못 짜서 옛 콘텐츠가 계속 나가는" 상태를
  // 운영에서 감지할 방법이 아예 없다.
  "SCHEDULE_EMPTY_KEPT",

  // 기기 시간대가 KST 가 아닌 경우. 편성 판정이 통째로 어긋나는데
  // 화면은 멀쩡해 보여서 이 신호가 없으면 알 방법이 없다.
  "DEVICE_TIMEZONE_MISMATCH",

  // 어드민이 보낸 편성 항목의 형식이 앱이 아는 형식과 달라서 버린 경우.
  // 두 저장소가 나뉘어 있어 형식이 어긋나도 알 방법이 없었고, 그동안은
  // "그럴듯하게 틀린 판정"이 조용히 통과했다. 이 신호가 그걸 드러낸다.
  "SCHEDULE_INVALID_ENTRY",
  // A4: 서버에서 편성을 못 읽음(갖고 있던 편성으로 계속)
  "SCHEDULE_FETCH_FAILED",
  // JWT 교체 2단계: 다시 로그인 실패(비밀번호 변경 등)
  "TOKEN_REFRESH_FAILED",
]);

const ALLOWED_ERROR_LOGS = new Set([
  "LOGIN_FAILED",
  "PLAYLIST_FETCH_ERROR",
  "VIDEO_STATUS_ERROR",
  "PLAYER_FATAL_ERROR",
  "QUBER_FATAL_ERROR",

  "VIDEO_AUTO_RELOAD",
]);

function sanitizeDocIdPart(value: string) {
  return value
    .replace(/\//g, "_")
    .replace(/\s+/g, "_")
    .replace(/[^\w.-]/g, "_")
    .slice(0, 80);
}


function normalizeForFirestore<T>(value: T): T {
  if (value === undefined) {
    return null as T;
  }

  if (value === null) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => normalizeForFirestore(item)) as T;
  }

  if (typeof value === "object") {
    const next: Record<string, unknown> = {};

    Object.entries(value as Record<string, unknown>).forEach(([key, item]) => {
      next[key] = normalizeForFirestore(item);
    });

    return next as T;
  }

  return value;
}

function shouldSendLog(eventType: string, level: LogLevel) {
  if (level === "error") {
    return ALLOWED_ERROR_LOGS.has(eventType);
  }

  if (level === "warn") {
    return ALLOWED_WARN_LOGS.has(eventType);
  }

  return ALLOWED_INFO_LOGS.has(eventType);
}

export async function sendDeviceLog(params: {
  deviceId?: string | number | null;
  eventType: string;
  level?: LogLevel;
  message?: string;
  url?: string;
  reloadCount?: number;
  payload?: unknown;
}) {
  try {
    const now = Date.now();
    const deviceId = String(params.deviceId || "unknown");
    const eventType = params.eventType || "UNKNOWN_EVENT";
    const level = params.level || "info";

    if (!shouldSendLog(eventType, level)) {
      return;
    }

    // 스로틀 키에 url 을 섞습니다.
    //
    // 예전에는 `deviceId:eventType` 이라, 플레이리스트에 깨진 영상이 3개면
    // 60초 안에 세 번 실패해도 **로그는 1건**이었고 남는 url 도 첫 번째
    // 것뿐이었습니다. 나머지 두 개는 존재 자체를 알 수 없었습니다.
    // eventType 당 하루 상한은 그대로라 폭주는 여전히 막힙니다.
    const throttleKey = `${deviceId}:${eventType}:${params.url || ""}`;
    const lastSentAt = lastSentMap[throttleKey] || 0;

    if (now - lastSentAt < LOG_THROTTLE_MS) return;

    if (!consumeLogQuota(eventType, level, now)) {
      return;
    }

    lastSentMap[throttleKey] = now;

    const safeDeviceId = sanitizeDocIdPart(deviceId);
    const safeEventType = sanitizeDocIdPart(String(eventType));
    const docId = `${safeDeviceId}_${now}_${safeEventType}`;

    const common = {
      deviceId,
      eventType,
      level,
      message: params.message || "",
      url: params.url || "",
      reloadCount: params.reloadCount ?? null,
      payload: params.payload ?? {},
      source: "android-native",
      clientCreatedAt: now,
    };

    // A3-1: 우리 서버로도(이중 전송). Firestore 를 기다리기 전에 넣습니다 —
    // Firestore 가 막힌 학교에서도 서버 쪽은 가도록.
    enqueueServerLog(normalizeForFirestore(common));

    if (!FIRESTORE_TELEMETRY_ENABLED) return;

    const logPayload = normalizeForFirestore({
      ...common,
      createdAt: serverTimestamp(),
    });

    await withTimeout(
      setDoc(doc(db, DEVICE_LOGS_COLLECTION, docId), logPayload),
      FIRESTORE_WRITE_TIMEOUT,
      "FIRESTORE_LOG_WRITE",
    );
  } catch (error) {
    console.log("[FIREBASE_LOG_FAILED]", error);
  }
}

export async function updateDeviceStatus(params: {
  deviceId?: string | number | null;
  online?: boolean;
  currentUrl?: string;
  lastHeartbeatAt?: number;
  reloadCount?: number;

  app?: {
    channel?: string | null;
    runtimeVersion?: string | null;
    updateId?: string | null;
    isEmbeddedLaunch?: boolean | null;
    version?: string | null;
  };

  player?: {
    mode?: "native" | "webview" | string;
    platform?: "android" | "tizen" | string;
    status?: string;
    reason?: string;

    currentIndex?: number | null;
    currentDisplayIndex?: number | null;
    contentsLength?: number | null;
    currentContentUrl?: string;
    currentContentType?: string;

    orientation?: "landscape" | "portrait" | "square" | string;
    orientationLabel?: string;
    windowWidth?: number;
    windowHeight?: number;

    pusherConnected?: boolean;
    lastError?: string | null;
    checkedAtClient?: number;
  };

  webview?: {
    isPlayerPage?: boolean;
    lastError?: string | null;
    reason?: string;
    currentIndex?: number | null;
    contentsLength?: number | null;
    currentContentUrl?: string;
    currentContentType?: string;
  };

  quber?: {
    firmwareVersion?: unknown;
    hdmiConnected?: unknown;
    displayStatus?: unknown;
    autoRunStatus?: unknown;
    lastCommand?: string | null;
    lastCommandResult?: unknown;
    lastError?: unknown;
  };

  network?: {
    connectType?: unknown;
    wifiSsid?: unknown;
    lastError?: unknown;
    // 앱이 netinfo 로 관찰한 연결 상태. 셋탑박스가 보고하는 connectType 과 달리
    // 앱 입장에서 실제로 통신이 가능한지를 나타낸다.
    isConnected?: boolean;
    lastOfflineMs?: number | null;
    lastOfflineAt?: number | null;
    checkedAtClient?: number;
  };

  payload?: unknown;
}) {
  try {
    const deviceId = String(params.deviceId || "unknown");
    const now = Date.now();

    const statusCommon = {
      deviceId,
      online: params.online ?? true,
      currentUrl: params.currentUrl || "",
      lastHeartbeatAt: params.lastHeartbeatAt ?? now,
      reloadCount: params.reloadCount ?? 0,

      app: params.app ?? {},

      player: {
        mode: "native",
        platform: "android",
        ...(params.player ?? {}),
      },

      // 기존 admin / WebView 호환용. 새 admin에서는 player를 우선 사용.
      webview: params.webview ?? {},

      quber: params.quber ?? {},
      network: params.network ?? {},
      payload: params.payload ?? {},

      clientUpdatedAt: now,
    };

    // A3-1: 우리 서버로도. 기다리지 않습니다 — 아래 Firestore 쓰기와 명령
    // 처리를 늦추지 않게. 실패는 postServerStatus 가 삼킵니다.
    void postServerStatus(deviceId, normalizeForFirestore(statusCommon));

    if (!FIRESTORE_TELEMETRY_ENABLED) return;

    const statusPayload = normalizeForFirestore({
      ...statusCommon,
      updatedAt: serverTimestamp(),
    });

    // 상태 쓰기도 같은 이유로 시간을 건다. 여기는 await 하는 호출부가
    // 있어서(updateQuberStatus) 멈추면 명령 처리 전체가 멈춘다.
    await withTimeout(
      setDoc(doc(db, DEVICE_STATUS_COLLECTION, deviceId), statusPayload, {
        merge: true,
      }),
      FIRESTORE_WRITE_TIMEOUT,
      "FIRESTORE_STATUS_WRITE",
    );
  } catch (error) {
    console.log("[FIREBASE_STATUS_FAILED]", error);
  }
}
