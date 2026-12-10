import { Pusher, PusherEvent } from "@pusher/pusher-websocket-react-native";
import NetInfo from "@react-native-community/netinfo";
import { useEventListener } from "expo";
import * as Updates from "expo-updates";
import {
  getCurrentVideoCacheSize,
  useVideoPlayer,
  VideoView,
} from "expo-video";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Animated,
  AppState,
  Dimensions,
  Image,
  NativeModules,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";

import { getActiveApiBase } from "../lib/apiClient";
import { fetchDevices, reportDeviceOrientation } from "../lib/deviceApi";
import { sendDeviceLog, updateDeviceStatus } from "../lib/firebaseLogger";
import {
  PlaylistBucket,
  extractDevicePlaylistIds,
  extractPlaylistBucketsForDevice,
  flattenPlaylistBuckets,
} from "../lib/playlist";
import {
  refreshTimeScheduleNow,
  subscribeTimeSchedule,
} from "../lib/scheduleStore";
import { setLogContext } from "../lib/logContext";
import { installAuthRefresh } from "../lib/authRefresh";

// JWT 교체 2단계: 옛 토큰이면 저장된 계정으로 다시 로그인(authRefresh.ts)
installAuthRefresh();
import {
  TimeScheduleEntry,
  formatLocalDateTime,
  resolveActivePlaylistIds,
} from "../lib/timeSchedule";
import {
  getSavedOrientation,
  getVideoAutoReloadState,
  saveOrientation,
  saveVideoAutoReloadState,
} from "../lib/storage";

// Quber 연동 가이드 8.4.2절에 "예외 발생 시 응답이 안 올 수도 있다"고 명시돼 있어,
// 네이티브 응답이 영영 안 오는 경우에도 상태 조회/명령 실행 흐름이 무한정
// 멈추지 않도록 모든 Quber 요청에 공통 타임아웃을 둔다. 이 값보다 오래
// 걸리면 실패(null)로 처리하고 다음 로직이 계속 진행되도록 한다.
const QUBER_REQUEST_TIMEOUT_MS = 3000;

type PlayerScreenProps = {
  token: string;
  deviceId: string;
  onLogout: () => void;
};

type ContentItem = {
  url: string;
  type: "image" | "video";
  duration?: number;
  title?: string;
  [key: string]: unknown;
};

type PlayerStatus = "loading" | "playing" | "empty" | "error";

type DeviceOrientation = "landscape" | "portrait" | "square" | "unknown";

type QuberModuleType = {
  sendRequest?: (jsonMsg: string) => Promise<string>;
};

type QuberStatusResult = {
  raw: Record<string, unknown>;
  quber: {
    firmwareVersion: unknown;
    hdmiConnected: unknown;
    displayStatus: unknown;
    autoRunStatus: unknown;
    lastCommand: string | null;
    lastCommandResult: unknown;
  };
  network: {
    connectType: unknown;
    wifiSsid: unknown;
    lastError?: string | null;
  };
};

type CurrentStatusPayload = {
  deviceId: string;
  online: boolean;
  currentUrl: string;
  app: {
    channel: string | null;
    runtimeVersion: string | null;
    updateId: string | null;
    isEmbeddedLaunch: boolean | null;
    /** 받아둔 영상이 차지한 바이트. 0 이면 캐시가 안 돌고 있다는 뜻이다. */
    videoCacheBytes: number | null;
  };
  player: {
    mode: "native";
    platform: "android";
    status: PlayerStatus;
    reason: string;
    currentIndex: number;
    currentDisplayIndex: number | null;
    contentsLength: number;
    currentContentUrl: string;
    currentContentType: string;
    pusherConnected: boolean;
    orientation: DeviceOrientation;
    orientationLabel: string;
    windowWidth: number;
    windowHeight: number;
    lastError: string | null;
    checkedAtClient: number;
  };
  network: {
    isConnected: boolean;
    lastOfflineMs: number | null;
    lastOfflineAt: number | null;
    checkedAtClient: number;
  };
};

const IMAGE_DURATION_SECONDS = 15;
const IMAGE_PREFETCH_TIMEOUT = 4000;
const VIDEO_START_TIMEOUT = 10000;
const TRANSITION_LOCK_TIMEOUT = 12000;
const IMAGE_STUCK_TIMEOUT = 45000;
const DISPLAY_WATCHDOG_INTERVAL = 10000;

/**
 * 영상이 "재생 중"인데 재생 위치가 이만큼 전진하지 않으면 멈춘 것으로 본다.
 *
 * 이 감시가 없을 때는 **영상 구간이 통째로 무방비**였다. 화면 정지 워치독은
 * 이미지만 봤고(activeContentTypeRef !== "image" 에서 즉시 반환),
 * VIDEO_START_TIMEOUT 은 시작만 감시하고 재생이 시작되면 해제된다.
 *
 * 그래서 CDN 이 TCP 연결은 유지한 채 바이트 공급을 멈추거나(버퍼 언더런)
 * 하드웨어 디코더가 프레임 출력에서 행이 나면, playToEnd 도 statusChange
 * 오류도 오지 않은 채 **마지막 프레임이 그대로 얼어붙었다.** 그 상태에서도
 * 어드민에는 status: "playing" 으로 보고됐다. 영상 1개짜리 플레이리스트는
 * 네이티브 loop 로 도는 설계라 playToEnd 자체가 정상 상황에서도 오지 않아,
 * 몇 시간 동안 생존 신호가 하나도 없었다.
 *
 * 20초로 둔다. 학교망에서 버퍼링 몇 초는 흔하지만 20초면 멈춘 것이다.
 */
const VIDEO_STALL_TIMEOUT = 20000;
const ERROR_RETRY_DELAY = 30000;

// 조회 오류 재시도의 상한. 30초에서 시작해 두 배씩 늘리다 여기서 멈춘다.
const ERROR_RETRY_MAX_DELAY = 5 * 60 * 1000;

// "재생할 콘텐츠가 없습니다" 상태에서 다시 조회해보는 간격.
// 백엔드 부하를 생각해 넉넉하게 잡는다(기기 40대 x 하루 288회).
const EMPTY_RETRY_DELAY = 5 * 60 * 1000;

/**
 * 재생 중에도 목록을 주기적으로 다시 조회하는 간격.
 *
 * 지금까지 콘텐츠가 바뀌는 길은 부팅 / Pusher refresh / 오류 재시도 셋뿐이었다.
 * **Pusher 가 죽으면 콘텐츠를 영영 바꿀 수 없었다.** 어드민에서 배정을 바꿔도
 * 기기는 예전 목록을 계속 틀고, 하트비트가 없던 시절에는 그 사실이 밖에서
 * 보이지도 않았다. 실제로 한 기기가 5월 목록을 4개월 동안 틀었다.
 *
 * Pusher 자동복구를 고쳤어도 학교 방화벽이 웹소켓을 영구히 막는 경우가 남는다.
 * 그래서 느리지만 확실한 길을 하나 더 둔다. Pusher 는 여전히 빠른 길이고
 * 이건 안전망이라, 간격은 넉넉해도 된다.
 *
 * 목록이 그대로면 applyContents 가 "unchanged" 로 그냥 돌아가므로
 * **재생에는 아무 영향이 없다.**
 */
const PLAYLIST_POLL_INTERVAL = 30 * 60 * 1000;

const NEXT_DELAY = 300;

// 영상 재생 실패가 짧은 시간 안에 반복되면(하드웨어 디코더가 한 번 망가지면
// 같은 플레이어 인스턴스가 계속 불안정해지는 경우가 흔하다) 사람이 어드민에서
// "앱 재시작"을 눌러줄 때까지 영상이 계속 막혀 있게 된다. 무인 운영 중인
// 학교가 많아서, 아래 임계값을 넘으면 관리자 버튼과 동일한 경로
// (reloadAppSafely)로 앱을 자동 재시작해 스스로 복구하도록 한다.
const VIDEO_FAILURE_WINDOW_MS = 5 * 60 * 1000;
const VIDEO_FAILURE_THRESHOLD = 3;
// 재시작 직후에도 계속 실패하는 상황(예: 원인이 디코더가 아니라 네트워크)에서
// 재시작이 무한 반복되는 것을 막는 최소 간격. 셋탑박스 재부팅까지는 하지 않고
// 앱 재시작만 이 간격을 두고 반복한다.
const VIDEO_AUTO_RELOAD_COOLDOWN_MS = 10 * 60 * 1000;

// 자동 재시작으로 카운트할 실패 사유.
//
// VIDEO_START_TIMEOUT(10초 안에 재생이 시작되지 않음)은 제외한다. 학교망이
// 혼잡하면 정상 영상도 10초를 넘길 수 있는데, 이걸 실패로 세면 짧은 플레이리스트
// 에서는 몇 분 안에 3회가 쌓여서 앱이 10분마다 재시작되는 상태에 빠진다.
// 앱을 재시작해도 네트워크 혼잡은 해결되지 않으므로 재시작할 이유도 없다.
// 자동 재시작이 실제로 도움이 되는 건 하드웨어 디코더가 망가진 경우다.
const VIDEO_AUTO_RELOAD_EVENT_TYPES = new Set([
  "VIDEO_STATUS_ERROR",
  "VIDEO_LOAD_ERROR",
]);

// 하루 자동 재시작 상한. 원인이 계속 남아 있는 기기가 종일 재시작을 반복하는
// 것을 막는다(쿨다운만 있으면 하루 144회까지 가능하다).
const VIDEO_AUTO_RELOAD_MAX_PER_DAY = 3;

// Pusher 연결이 끊긴 채로 남아 있지 않은지 주기적으로 확인하는 간격.
const PUSHER_RECONNECT_CHECK_INTERVAL = 60 * 1000;

// 붙어 있는 것처럼 보여도 이 횟수마다 한 번은 강제로 다시 붙여본다.
// (60초 x 5 = 5분)
const PUSHER_FORCE_RECONNECT_TICKS = 5;

/**
 * Pusher 셋업이 실패했을 때 다시 시도하기까지의 간격(지수 백오프의 시작값).
 *
 * 셋업 이펙트의 deps 는 [deviceId] 인데 deviceId 는 로그아웃 전까지 바뀌지
 * 않는다. 그래서 **셋업이 한 번 실패하면 다시 돌 트리거가 아예 없었다.**
 * catch 에서 플래그를 되돌려 놓지만 되돌린 플래그를 볼 사람이 없었다.
 * 재연결 워치독도 pusherRef.current 가 null 이면(= getInstance 자체가 던진
 * 경우) 60초마다 콘솔만 찍고 아무것도 하지 않았다.
 *
 * 정전 복구 직후처럼 앱이 네트워크보다 먼저 뜨면 그 길로 어드민 명령이
 * 영영 닿지 않는 기기가 된다.
 */
const PUSHER_SETUP_RETRY_DELAY = 30 * 1000;
const PUSHER_SETUP_RETRY_MAX_DELAY = 10 * 60 * 1000;

/**
 * 살아 있다는 신호를 남기는 주기.
 *
 * 예전에는 updateDeviceStatus 가 **어드민이 Pusher 로 명령을 보냈을 때만**
 * 불렸다. 그래서 어드민에서 "상태가 오래됐다"를 봐도 그게 전원이 꺼진 건지,
 * 망이 끊긴 건지, Pusher 만 죽은 건지 구별할 수 없었다. 조용한 기기가
 * 정상인지 사망인지 알 방법이 아예 없었던 셈이다.
 *
 * Firestore 쓰기 비용 때문에 짧게 두지 않는다. 40대 x 96회/일 = 3,840건.
 */
const HEARTBEAT_INTERVAL = 15 * 60 * 1000;

/** KST = UTC+9. 편성 판정이 기기 로컬 시간대를 그대로 쓰므로 여기에 맞아야 한다. */
const KST_OFFSET_MINUTES = 540;

/**
 * 부팅 후 첫 업데이트 확인까지의 여유.
 *
 * 바로 확인하지 않는다. 부팅 직후는 네트워크가 아직 안 붙어 있을 수 있고,
 * 무엇보다 **화면에 콘텐츠가 먼저 떠야** 한다. 확인·적용은 그 다음이다.
 */
const UPDATE_BOOT_CHECK_DELAY = 2 * 60 * 1000;

/** 부팅 확인 이후, 시각을 다시 확인하는 간격. */
const UPDATE_PERIODIC_CHECK_INTERVAL = 60 * 60 * 1000;

/**
 * 주기 확인이 실제로 업데이트를 적용하는 시간대 (기기 로컬 = KST).
 *
 * 업데이트를 받으면 `Updates.reloadAsync()` 로 앱이 재시작되므로 화면이
 * 몇 초 끊긴다. 수업 중에 그러면 안 된다. 새벽에만 적용한다.
 *
 * 밤에 셋탑 전원을 내리는 학교는 이 창을 못 만나지만, 아침에 켜질 때
 * 부팅 확인이 대신 잡는다. 둘이 짝이다.
 */
const UPDATE_QUIET_HOUR_START = 3;
const UPDATE_QUIET_HOUR_END = 5;

// 앱이 짧은 간격으로 백그라운드/포그라운드를 반복하는 기기에서, 복귀마다
// 현재 콘텐츠를 처음부터 다시 재생하면 화면이 계속 끊긴다. 이 간격 안에
// 다시 복귀하면 재생 재시작은 생략한다(Pusher 재연결은 그대로 시도한다).
const APP_RESUME_REPLAY_MIN_INTERVAL = 5000;

// 콘텐츠가 1개뿐인 플레이리스트에서 그 콘텐츠가 계속 실패하면, 같은 인덱스로
// 되돌아오는 재시도가 NEXT_DELAY(300ms) 간격으로 무한 반복된다. 기기와 CDN에
// 부담이 되므로 실패가 이어질수록 간격을 늘린다. 정상 재생되면 초기화된다.
const SAME_INDEX_RETRY_MAX_DELAY = 30000;

// 콘텐츠 1개짜리 영상을 되감아 재생한 뒤, 실제로 재생이 시작됐는지 확인하는 지연.
const SINGLE_VIDEO_REPLAY_CHECK_DELAY = 2000;

// 화면에 아무것도 없는 상태가 이만큼 이어지면 안내 문구를 띄운다.
// (전환 중 아주 짧게 비는 순간에 문구가 번쩍이는 것을 막는다)
const BLANK_SCREEN_NOTICE_DELAY = 3000;

const PACKAGE_NAME = "com.infoon.tv";

const PUSHER_KEY = process.env.EXPO_PUBLIC_PUSHER_KEY || "a707a1d344893077c43d";
const PUSHER_CLUSTER = process.env.EXPO_PUBLIC_PUSHER_CLUSTER || "ap3";

/**
 * 같은 명령을 두 번 처리하지 않기 위해 기억해두는 개수와 시간.
 *
 * 어드민은 명령을 **한 번만** 발행하는데(odige 의 /api/pusher/trigger 는
 * pusher.trigger 를 1회 호출한다) 앱에는 **정확히 두 번** 들어온다.
 * 네이티브 브리지(@pusher/pusher-websocket-react-native 1.3.5)의
 * subscribe 가 `pusher.subscribe(channelName, this)` 와
 * `channel.bindGlobal(this)` 로 같은 인스턴스를 두 경로에 등록하기 때문이다.
 * 재구독으로 늘지는 않아(Set 이라 중복 제거) 항상 2배로 고정된다.
 *
 * 라이브러리를 고치는 대신 **앱이 같은 명령에 두 번 반응하지 않게** 한다.
 * Pusher 자체도 exactly-once 를 보장하지 않으므로, 중복 수신은 어차피
 * 막아야 하는 것이다.
 *
 * 어드민이 명령마다 실어 보내는 requestedAt 이 열쇠다. 같은 버튼을 다시
 * 누르면 값이 달라지므로 "두 번 누른 것"은 정상적으로 두 번 처리된다.
 */
const PUSHER_DEDUPE_MAX_KEYS = 40;
const PUSHER_DEDUPE_TTL = 60 * 1000;

const PUSHER_REFRESH_EVENT = "refresh";
const PUSHER_STATUS_REQUEST_EVENT = "status_request";
const PUSHER_CHECK_UPDATE_EVENT = "check-update";

const CONTROL_CHANNEL_PREFIX = "tv-control";
const NATIVE_CHANNEL_PREFIX = "tv-native";

const QuberModule = NativeModules.QuberModule as QuberModuleType | undefined;

function getCurrentDeviceOrientation() {
  try {
    const { width, height } = Dimensions.get("window");

    let orientation: DeviceOrientation = "unknown";

    if (width > height) {
      orientation = "landscape";
    } else if (height > width) {
      orientation = "portrait";
    } else if (width === height && width > 0) {
      orientation = "square";
    }

    return {
      orientation,
      orientationLabel:
        orientation === "landscape"
          ? "가로"
          : orientation === "portrait"
            ? "세로"
            : orientation === "square"
              ? "정방형"
              : "알 수 없음",
      windowWidth: width,
      windowHeight: height,
    };
  } catch {
    return {
      orientation: "unknown" as DeviceOrientation,
      orientationLabel: "알 수 없음",
      windowWidth: 0,
      windowHeight: 0,
    };
  }
}

function getErrorMessage(error: unknown) {
  if (!error) return "UNKNOWN_ERROR";
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;

  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  const timeoutPromise = new Promise<T>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(timeoutMessage));
    }, timeoutMs);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  });
}

function makeRequestId() {
  const now = new Date();
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");

  return (
    now.getFullYear().toString() +
    pad(now.getMonth() + 1) +
    pad(now.getDate()) +
    pad(now.getHours()) +
    pad(now.getMinutes()) +
    pad(now.getSeconds()) +
    pad(now.getMilliseconds(), 3)
  );
}

function parsePusherData(data: unknown) {
  if (!data) return null;

  if (typeof data === "object") {
    return data;
  }

  if (typeof data === "string") {
    try {
      return JSON.parse(data);
    } catch {
      return data;
    }
  }

  return data;
}

function parseQuberResponse(response: unknown) {
  if (!response) return null;

  if (typeof response === "string") {
    try {
      return JSON.parse(response);
    } catch {
      return response;
    }
  }

  return response;
}

function getQuberParams(response: unknown) {
  const parsed = parseQuberResponse(response);

  if (parsed && typeof parsed === "object" && "params" in parsed) {
    return (parsed as { params?: Record<string, unknown> }).params || {};
  }

  return {};
}

/**
 * 캐시 사용량. 네이티브가 이 API 를 갖고 있지 않은 빌드에서도
 * 상태 보고 전체가 깨지면 안 되므로 실패는 null 로 흘린다.
 */
function getVideoCacheBytes(): number | null {
  try {
    return getCurrentVideoCacheSize();
  } catch {
    return null;
  }
}

function getAppStatusPayload() {
  return {
    channel: Updates.channel ?? null,
    runtimeVersion: Updates.runtimeVersion ?? null,
    updateId: Updates.updateId ?? null,
    isEmbeddedLaunch: Updates.isEmbeddedLaunch ?? null,
    videoCacheBytes: getVideoCacheBytes(),
  };
}

async function sendQuberRequest(
  cmdCode: string,
  params?: Record<string, unknown> | unknown[],
) {
  try {
    if (!QuberModule || typeof QuberModule.sendRequest !== "function") {
      console.log("[QUBER] QuberModule not available");
      return null;
    }

    const payload: Record<string, unknown> = {
      requestId: makeRequestId(),
      cmdCode,
    };

    if (params) {
      payload.params = params;
    }

    const response = await withTimeout(
      QuberModule.sendRequest(JSON.stringify(payload)),
      QUBER_REQUEST_TIMEOUT_MS,
      `QUBER_${cmdCode}_TIMEOUT`,
    );

    console.log("[QUBER] response:", {
      cmdCode,
      response,
    });

    return response;
  } catch (error) {
    console.log("[QUBER] request failed:", {
      cmdCode,
      error,
    });

    return null;
  }
}

async function setupAutoRun() {
  try {
    const setResult = await sendQuberRequest("213019", {
      packageName: PACKAGE_NAME,
    });

    console.log("[QUBER] AutoRun set:", setResult);

    const readResult = await sendQuberRequest("211034");

    console.log("[QUBER] AutoRun read:", readResult);

    return {
      setResult: parseQuberResponse(setResult),
      readResult: parseQuberResponse(readResult),
    };
  } catch (error) {
    console.log("[QUBER] AutoRun setup failed:", error);

    return {
      setResult: null,
      readResult: null,
      error: getErrorMessage(error),
    };
  }
}

/** Quber 응답에서 resultCode 를 꺼낸다. "2000"이면 성공. */
function getQuberResultCode(response: unknown) {
  const parsed = parseQuberResponse(response);

  if (!parsed || typeof parsed !== "object") return null;

  const value = (parsed as Record<string, unknown>).resultCode;

  return value == null ? null : String(value);
}

function isQuberOk(response: unknown) {
  const code = getQuberResultCode(response);

  // 2000~2007 은 성공 계열(2007 = 재부팅 예정 등).
  return !!code && code.startsWith("200");
}

async function turnTvOnByCec() {
  return sendQuberRequest("215031", {
    status: "on",
  });
}

async function turnTvStandbyByCec() {
  return sendQuberRequest("215031", {
    status: "standby",
  });
}

/**
 * HDMI 출력을 켠다.
 *
 * 연동 가이드에 onStatus 의 정확한 타입이 명시돼 있지 않아, 지금까지 문자열
 * "true" 만 보내고 결과를 확인하지 않았다. 형식이 틀리면 4003/4004 로 조용히
 * 실패한다. 문자열로 실패하면 boolean 으로 한 번 더 시도하고, 두 시도의
 * 결과를 모두 돌려줘서 어드민 "명령 결과"에서 원인을 볼 수 있게 한다.
 */
async function setHdmiOutputOn() {
  const stringAttempt = await sendQuberRequest("213020", {
    onStatus: "true",
  });

  if (isQuberOk(stringAttempt)) {
    return {
      stringAttempt: parseQuberResponse(stringAttempt),
      booleanAttempt: null,
    };
  }

  const booleanAttempt = await sendQuberRequest("213020", {
    onStatus: true,
  });

  return {
    stringAttempt: parseQuberResponse(stringAttempt),
    booleanAttempt: parseQuberResponse(booleanAttempt),
  };
}

/** TV ON 직후 실제로 화면이 나오는 상태인지 확인한다. */
async function readDisplayDiagnostics() {
  const hdmiCable = await sendQuberRequest("211024");
  const stbDisplay = await sendQuberRequest("211023");
  const displayDevice = await sendQuberRequest("111009");

  return {
    hdmiCable: parseQuberResponse(hdmiCable),
    stbDisplay: parseQuberResponse(stbDisplay),
    displayDevice: parseQuberResponse(displayDevice),
  };
}

async function rebootSetTopBox() {
  return sendQuberRequest("215001");
}

/**
 * 어드민에서 지정한 요일별 On/Off 스케줄을 STB에 그대로 반영한다.
 * schedule 은 [{ dayOfWeek, wakeupTime, sleepTime, rebootTime }, ...] 형태이며
 * 각 시간 값은 "-1"(사용 안 함) 또는 "HH:MM" 이다. 유효성 검사는 어드민 쪽에서
 * 미리 하고, 여기서는 받은 배열을 그대로 213004 로 전달만 한다.
 */
async function setStbSchedule(schedule: unknown[]) {
  return sendQuberRequest("213004", schedule);
}

async function readStbSchedule() {
  return sendQuberRequest("211004");
}

async function readQuberDeviceStatus(): Promise<QuberStatusResult> {
  // 6개를 순차로 조회한다. 동시에 보내는 방법도 고려했지만, requestId가
  // "yyyyMMddHHmmssSSS"(밀리초 단위) 형식으로 고정돼 있어 완전히 동시에
  // 보내면 같은 밀리초에 requestId가 중복될 수 있고, 네이티브 모듈이
  // requestId만으로 응답을 매칭한다면 서로 다른 명령의 응답이 잘못
  // 매칭될 위험이 있다(이 부분은 네이티브 모듈 구현을 확인할 수 없어
  // 확신할 수 없음). 순차 처리를 유지하는 대신, 각 요청 자체에
  // 타임아웃(QUBER_REQUEST_TIMEOUT_MS, sendQuberRequest 내부)을 둬서
  // 하나가 응답이 없어도 최대 그 시간만큼만 지연되고 다음 조회로 넘어가도록 함.
  const firmwareResponse = await sendQuberRequest("211006");
  const hdmiResponse = await sendQuberRequest("211024");
  const displayResponse = await sendQuberRequest("111009");
  const networkTypeResponse = await sendQuberRequest("211022");
  const wifiSsidResponse = await sendQuberRequest("211015");
  const autoRunResponse = await sendQuberRequest("211034");

  const firmwareParams = getQuberParams(firmwareResponse);
  const hdmiParams = getQuberParams(hdmiResponse);
  const displayParams = getQuberParams(displayResponse);
  const networkTypeParams = getQuberParams(networkTypeResponse);
  const wifiSsidParams = getQuberParams(wifiSsidResponse);

  return {
    raw: {
      firmwareResponse: parseQuberResponse(firmwareResponse),
      hdmiResponse: parseQuberResponse(hdmiResponse),
      displayResponse: parseQuberResponse(displayResponse),
      networkTypeResponse: parseQuberResponse(networkTypeResponse),
      wifiSsidResponse: parseQuberResponse(wifiSsidResponse),
      autoRunResponse: parseQuberResponse(autoRunResponse),
    },
    quber: {
      firmwareVersion: firmwareParams.firmwareVersion ?? null,
      hdmiConnected: hdmiParams.connectStatus ?? null,
      displayStatus: displayParams.readDisplayStatus ?? null,
      autoRunStatus: parseQuberResponse(autoRunResponse),
      lastCommand: "READ_STATUS",
      lastCommandResult: null,
    },
    network: {
      connectType: networkTypeParams.connectType ?? null,
      wifiSsid: wifiSsidParams.SSID ?? null,
    },
  };
}

function normalizeNativeCommand(eventName: string, eventData: unknown) {
  let command = eventName;

  if (
    eventName === "quber_command" &&
    eventData &&
    typeof eventData === "object"
  ) {
    const data = eventData as Record<string, unknown>;

    if (typeof data.command === "string") {
      command = data.command;
    } else if (typeof data.event === "string") {
      command = data.event;
    }
  }

  switch (command) {
    case "reload-app":
    case "app-reload":
    case "restart-app":
    case "app-restart":
      return "reload-app";

    case "reboot":
    case "reboot-device":
    case "restart-device":
    case "settop-reboot":
      return "reboot";

    case "tv-on":
    case "display-on":
    case "hdmi-on":
      return "tv-on";

    case "tv-off":
    case "power-off":
    case "display-off":
    case "hdmi-off":
      return "tv-off";

    case "check-update":
    case "update-check":
    case "apply-update":
    case "app-update-apply":
      return "check-update";

    case "reapply-autorun":
    case "autorun-reapply":
    case "set-autorun":
    case "autorun-set":
      return "reapply-autorun";

    case "set-schedule":
    case "schedule-set":
    case "update-schedule":
      return "set-schedule";

    case "read-schedule":
    case "get-schedule":
    case "schedule-read":
      return "read-schedule";

    default:
      return command;
  }
}

/**
 * 편성 섀도 모드 재평가 주기.
 *
 * 이 단계에서는 판정만 하고 재생은 바꾸지 않는다. 30초마다 다시 계산하되
 * **결과가 달라졌을 때만** 로그를 남긴다(로그 일일 상한이 있으므로).
 *
 * 로그 스로틀(LOG_THROTTLE_MS)과 같은 60초로 두면, 타이머 드리프트로 평가가
 * 59.9초 시점에 걸릴 때 로그가 아무 흔적 없이 버려진다. 절반으로 줄여 피한다.
 */
const SCHEDULE_SHADOW_INTERVAL = 30_000;

/**
 * ★ 킬 스위치 — 편성을 실제 재생에 반영할지.
 *
 * `false` 면 판정은 하되 결과를 재생에 쓰지 않는다(섀도 모드). 지금까지의
 * 동작과 완전히 같다. 무인 40대에 나가는 변경이라 **끈 채로 배포해서 앱이
 * 멀쩡한 것부터 확인하고, 그다음에 켠다.**
 *
 * 문제가 생기면 이 값을 false 로 되돌리고 OTA 한 번이면 원복된다. 어드민
 * 편성 데이터를 지울 필요가 없다.
 */
const SCHEDULE_ENABLED = true;

/**
 * 편성 판정 결과가 "지금 틀 게 하나도 없다"로 나왔을 때 화면을 비울지.
 *
 * `true` = 비우지 않고 **직전 재생을 그대로 유지**한다.
 *
 * 이 경우는 배정된 플레이리스트가 전부 편성을 갖고 있고 그게 전부 지나버린
 * 때에만 나온다(채우기 담당조차 없는 상태). 드물지만 불가능하지는 않다.
 * 그때 화면을 비우면 복도에 걸린 TV 가 까맣게 남고, 셋탑박스는 무인이라
 * 아무도 모른 채 며칠이 갈 수 있다. **편성 때문에 검은 화면이 되는 경로는
 * 만들지 않는다** 는 판단이다. 대신 warn 로그를 남겨 어드민에서 보이게 한다.
 */
const KEEP_PLAYING_WHEN_SCHEDULE_EMPTY = true;

/**
 * 이미지 전환 후 앞 레이어를 내리기까지의 지연.
 *
 * 뒤 레이어(back)의 source 를 새 이미지로 바꾸면 안드로이드가 비트맵을 붙이기까지
 * 몇 프레임이 걸린다. 그런데 그 순간 앞 레이어(front)를 같이 내려버리면 그 몇
 * 프레임 동안 가릴 게 없어서 media 의 검은 배경이 그대로 보인다 — 이게 이미지가
 * 바뀔 때마다 깜빡이던 원인이다.
 *
 * front 를 조금 더 띄워둬서 back 이 그려질 시간을 준다. 이미지는 이미
 * prefetch 되어 있으므로 이 정도면 충분하다.
 */
const FRONT_IMAGE_RELEASE_DELAY = 200;

/**
 * 그래도 뒤 레이어가 안 그려졌을 때 앞 레이어를 내리는 한계 시각.
 *
 * 200ms 는 "보통은 충분한" 값이지 보장이 아니다. 큰 이미지는 뒤 레이어에
 * 다시 붙는 데 그보다 오래 걸리고, 그 사이에 앞 레이어를 내리면 **가릴 것이
 * 없어 검은 화면이 한 번 스친다.** 실기기에서 선생님이 올린 이미지 한 장이
 * 로드에 2.3초 걸리는 것이 logcat 으로 확인됐다.
 *
 * 앞·뒤 레이어는 이 시점에 같은 이미지를 그리고 있으므로 더 띄워둬도
 * 화면은 달라지지 않는다. 기다리는 쪽이 언제나 안전하다.
 */
const FRONT_IMAGE_RELEASE_MAX = 1500;

/**
 * 이미지끼리 넘어갈 때의 크로스페이드 길이.
 *
 * 100ms 였는데 사실상 하드컷이라 "확 바뀐다"는 인상을 준다. 사이니지에서는
 * 400ms 안팎이 자연스럽다.
 *
 * 이 시간은 **콘텐츠 표시 시간을 갉아먹지 않는다.** 재생 시간 타이머는 페이드가
 * 끝난 뒤(completeImageTransition)에 시작하므로, 전환 주기만 그만큼 길어진다.
 *
 * opacity 애니메이션은 useNativeDriver 라 JS 스레드 부하가 없다. 다만 이 시간
 * 동안 1080p 레이어 두 장이 합성되므로, 저사양 기기에서 페이드가 끊겨 보이면
 * 이 값을 줄이면 된다.
 */
const IMAGE_CROSSFADE_DURATION = 400;

/**
 * front 이미지를 언제까지 기다렸다가 그냥 넘어갈지.
 *
 * 일부 Android TV 에서 `onLoadEnd` 가 아예 오지 않는다. 그걸 대비한
 * 안전장치인데, 하나의 고정값(1.5초)으로 두면 **느린 로드까지 같이
 * 잘라버린다.**
 *
 * 캐시에 올라가 있으면(prefetch 성공) 비트맵이 이미 있으므로 짧게 기다렸다
 * 크로스페이드를 걸어도 안전하다. 캐시에 못 올렸는데 1.5초 만에 페이드를
 * 걸면 **아직 그림이 없는 front 레이어(배경 검정)가 서서히 화면을 덮었다가
 * 이미지가 툭 나타난다.** 실기기에서 "뚝뚝 끊긴다"고 보이던 모습이 이것이다.
 */
const IMAGE_COMMIT_FALLBACK_CACHED = 1500;
const IMAGE_COMMIT_FALLBACK_UNCACHED = 5000;

/**
 * 재생 목록이 실제로 바뀌었는지 비교하기 위한 서명.
 *
 * 정렬해서 비교한다. 백엔드가 플레이리스트/콘텐츠 순서를 매번 같은 순서로
 * 돌려준다는 보장이 없는데, 순서만 달라진 것을 "변경"으로 보면 새로고침마다
 * 재생이 처음으로 돌아가 버린다. 추가·삭제·교체는 정렬해도 잡힌다.
 */
function getContentsSignature(contents: ContentItem[]) {
  return contents
    .map((content) => `${content.type}:${content.url}:${content.duration}`)
    .sort()
    .join("|");
}

export function PlayerScreen({ token, deviceId, onLogout }: PlayerScreenProps) {
  const [status, setStatus] = useState<PlayerStatus>("loading");
  const [, setContents] = useState<ContentItem[]>([]);
  // ── 편성 섀도 모드 ────────────────────────────────────────────
  // 아래 값들은 **재생에 전혀 쓰이지 않고, 리렌더도 일으키지 않는다.**
  // 판정 결과를 로그로만 남기는 단계라, 여기서 무슨 일이 나도 화면은
  // 지금까지와 똑같이 돌아야 한다.
  const assignedPlaylistIdsRef = useRef<number[]>([]);
  // 판정 이펙트가 편성표를 **의존성이 아니라 ref 로** 읽는다.
  // 의존성에 넣으면 스냅샷이 올 때마다(내용이 같아도 배열 참조가 바뀐다)
  // 이펙트가 재생성되면서 아래 서명이 초기화돼 같은 로그를 다시 보내고,
  // 30초 타이머도 매번 0부터 다시 시작한다.
  const scheduleEntriesRef = useRef<TimeScheduleEntry[]>([]);
  const shadowSignatureRef = useRef<string>("");
  // 마지막으로 조회에 성공한 플레이리스트별 콘텐츠.
  // 편성 재평가는 이걸 다시 걸러내기만 하므로 **네트워크를 타지 않는다.**
  // 덕분에 오프라인에서도 시간대 전환이 계속 돈다.
  const playlistBucketsRef = useRef<PlaylistBucket[]>([]);
  // "틀 게 없어서 유지했다" 로그를 30초마다 반복해서 보내지 않기 위한 표식.
  const emptyKeptSignatureRef = useRef<string>("");
  const [currentIndex, setCurrentIndex] = useState(0);
  // 콘텐츠가 1개뿐인 플레이리스트에서 "다음"이 자기 자신인 경우를 위한 카운터.
  // setCurrentIndex 에 같은 값을 넣으면 React 가 리렌더를 건너뛰어서
  // currentIndex 에 걸린 재생 이펙트가 다시 돌지 않는다. 그 경우 이 값을 올려
  // 재생을 명시적으로 한 번 더 트리거한다. (아래 scheduleIndexChange 참고)
  const [replayTick, setReplayTick] = useState(0);
  // 네트워크가 끊긴 상태인지. 화면 안내를 띄우는 데 쓴다.
  const [isOffline, setIsOffline] = useState(false);
  // 실제로 안내를 표시할지. 전환 중 아주 짧게 화면이 비는 순간에 문구가
  // 번쩍이지 않도록 몇 초 지연을 둔 뒤에 켠다.
  const [showOfflineNotice, setShowOfflineNotice] = useState(false);
  // 화면에 붙어 있는(back 레이어) 이미지가 로드에 실패했는지.
  // URL 상태값은 그대로 남아 있어도 실제로는 아무것도 안 보이는 상태이므로,
  // 안내 문구를 띄울지 판단할 때 이 값을 함께 본다.
  // (오래 켜둔 기기에서 안드로이드가 비트맵을 버리고 다시 받으려다 실패하는 경우)
  const [backImageFailed, setBackImageFailed] = useState(false);
  const [, setCurrentImageUrl] = useState("");
  const [backImageUrl, setBackImageUrl] = useState("");
  const [frontImageUrl, setFrontImageUrl] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [pusherConnected, setPusherConnected] = useState(false);
  const [videoVisible, setVideoVisible] = useState(false);
  /**
   * 지금 재생 목록에 영상이 하나라도 있는지.
   *
   * 이미지만 재생하는 동안에도 VideoView 가 계속 붙어 있었다. 숨길 때
   * `opacity: 0` 만 주는데, surfaceType 이 textureView 라 **투명해도 매 프레임
   * 합성 비용을 낸다.** 400ms 크로스페이드 동안 1080p 레이어가 두 장이 아니라
   * 세 장 합성되는 셈이라, 저사양 셋탑에서 페이드가 끊겨 보인다.
   */
  const [hasVideoContent, setHasVideoContent] = useState(false);
  /** 플레이어에 소스가 올라가 있는지. 불필요한 replace(null) 을 막는다. */
  const hasVideoSourceRef = useRef(false);

  const contentsRef = useRef<ContentItem[]>([]);
  const currentIndexRef = useRef(0);
  const imageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const videoStartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nextTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 같은 인덱스로 연속 재시도한 횟수(백오프 계산용).
  const sameIndexRetryRef = useRef(0);
  // 콘텐츠 1개짜리 영상 되감기 후 재생 여부를 확인하는 타이머.
  const singleVideoReplayTimerRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  const playSeqRef = useRef(0);
  const currentImageUrlRef = useRef("");
  const frontImageOpacityRef = useRef(new Animated.Value(0));
  /** 뒤 레이어가 현재 이미지를 실제로 그렸는지 (앞 레이어를 언제 내릴지 판단) */
  const backImageReadyRef = useRef(false);
  /**
   * 지금 크로스페이드 중인 대상. 애니메이션 콜백의 신원 확인용.
   *
   * 콜백에서 `finished` 를 무시하게 되면서 seq 만으로는 부족해졌다.
   * 예를 들어 페이드 도중 그 이미지가 onError 를 내면 handleImageError 가
   * 다음으로 넘기는데, 그 사이 seq 는 아직 그대로라 **실패한 URL 이 뒤
   * 레이어에 올라가고 남의 락까지 풀린다.** 페이드를 중단시키는 쪽에서
   * 이 값을 비우면 콜백이 스스로 걸러진다.
   */
  const activeCrossfadeRef = useRef<unknown>(null);
  const pendingImageRef = useRef<{
    seq: number;
    url: string;
    durationMs: number;
    /** prefetch 로 캐시에 올리는 데 성공했는지. 크로스페이드 가능 여부를 가른다. */
    prefetched: boolean;
  } | null>(null);
  // 전환이 끝난 뒤 앞 레이어를 내리는 타이머 (FRONT_IMAGE_RELEASE_DELAY 참고)
  const frontImageReleaseTimerRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  const pendingImageFallbackTimerRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  const videoVisibleRef = useRef(false);
  const activeContentTypeRef = useRef<"image" | "video" | null>(null);
  const isPreparingVideoRef = useRef(false);
  const activeVideoSeqRef = useRef(0);
  const preparingVideoSeqRef = useRef(0);
  const isTransitioningRef = useRef(false);
  const transitionLockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const lastDisplayChangedAtRef = useRef(Date.now());
  /** 마지막으로 확인한 영상 재생 위치(초)와 그때의 시각. 정지 감시용. */
  const lastVideoPositionRef = useRef(-1);
  const lastVideoProgressAtRef = useRef(0);
  /**
   * 앱이 화면 앞에 있는지.
   *
   * 영상 정지 감시가 이 값을 본다. expo-video 는 앱이 백그라운드로 가면
   * 플레이어를 스스로 일시정지하는데, timeUpdate 를 쏘는 시계는 멈추지
   * 않고 JS 타이머도 계속 돈다. 그래서 **백그라운드에 20초만 있어도
   * 정지로 오인해 콘텐츠를 계속 넘긴다.** 복귀했을 때 엉뚱한 인덱스에서
   * 시작하게 된다.
   */
  const isAppActiveRef = useRef(true);
  const currentImageDurationMsRef = useRef(IMAGE_DURATION_SECONDS * 1000);

  // 영상 재생 실패 시각 목록(최근 VIDEO_FAILURE_WINDOW_MS 구간만 유지)과
  // 마지막 자동 재시작 시각. 자동 복구 판단에만 쓴다.
  const videoFailureTimesRef = useRef<number[]>([]);
  const lastVideoAutoReloadAtRef = useRef(0);
  // 오늘 자동 재시작한 횟수. 재시작을 넘어서도 유지되도록 디스크에 함께 남긴다.
  const autoReloadCountTodayRef = useRef(0);
  const isAutoReloadingRef = useRef(false);
  // netinfo로 관찰한 현재 연결 상태. 판정에 쓰는 값은 isConnected 하나뿐이다.
  // (isInternetReachable 은 학교망처럼 검증 엔드포인트가 막힌 환경에서 계속
  //  false로 보고될 수 있어 판정에 쓰지 않는다)
  //
  // 오프라인 구간에서는 어차피 서버로 로그를 보낼 수 없으므로 그때는 기기 로그만
  // 남기고, 온라인으로 돌아왔을 때 한 번만 요약 로그를 보낸다.
  const networkStateRef = useRef<{
    isConnected: boolean;
    offlineSince: number;
    // 마지막으로 끊겼다가 복구됐을 때의 오프라인 지속 시간(ms)과 그 시각.
    // 기기가 오프라인인 동안에는 어드민에 아무것도 못 올리므로, 복구된 뒤에
    // "직전에 언제 얼마나 끊겨 있었는지"를 상태로 남겨야 확인이 가능하다.
    lastOfflineMs: number;
    lastOfflineAt: number;
  }>({
    isConnected: true,
    offlineSince: 0,
    lastOfflineMs: 0,
    lastOfflineAt: 0,
  });

  // 백그라운드 복귀·네트워크 복구 시 Pusher 를 다시 붙이기 위한 참조.
  const reconnectPusherRef = useRef<(reason: string) => Promise<void>>(
    async () => {},
  );
  // 마지막으로 복귀하면서 재생을 다시 시작한 시각.
  const lastResumeReplayAtRef = useRef(0);

  const registerVideoFailureRef = useRef<
    (eventType: string, url: string, message: string) => void
  >(() => {});
  // 앱이 백그라운드에서 돌아왔을 때 현재 콘텐츠를 다시 재생하기 위한 참조.
  const playCurrentRef = useRef<() => void>(() => {});
  // 마지막으로 반영한 콘텐츠 목록의 서명. 새로고침 때 실제로 바뀌었는지 판단한다.
  const contentsSignatureRef = useRef<string>("");

  const pusherRef = useRef<Pusher | null>(null);
  const pusherChannelNamesRef = useRef<string[]>([]);
  const isPusherSetupRef = useRef(false);
  const pusherSetupKeyRef = useRef<string | null>(null);
  /** 셋업 실패 후 다시 시도하기 위한 트리거. 늘리면 셋업 이펙트가 다시 돈다. */
  const [pusherSetupAttempt, setPusherSetupAttempt] = useState(0);
  const pusherSetupFailCountRef = useRef(0);
  const pusherSetupRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  const loadPlaylistRef = useRef<(reason?: string) => Promise<void>>(
    async () => {},
  );

  const handleNativeCommandRef = useRef<
    (
      eventName: string,
      eventData: unknown,
      channelName: string,
    ) => Promise<void>
  >(async () => {});

  const handleStatusRequestRef = useRef<(eventData?: unknown) => Promise<void>>(
    async () => {},
  );

  const checkAndApplyUpdateRef = useRef<
    (reason: string, eventData?: unknown) => Promise<void>
  >(async () => {});

  const isCheckingUpdateRef = useRef(false);

  const statusSnapshotRef = useRef({
    status: "loading" as PlayerStatus,
    errorMessage: "",
    pusherConnected: false,
  });

  const getCurrentStatusPayloadRef = useRef<
    (reason: string) => CurrentStatusPayload
  >(() => ({
    deviceId,
    online: true,
    currentUrl: "",
    app: getAppStatusPayload(),
    player: {
      mode: "native",
      platform: "android",
      status: "loading",
      reason: "UNKNOWN",
      currentIndex: 0,
      currentDisplayIndex: null,
      contentsLength: 0,
      currentContentUrl: "",
      currentContentType: "",
      pusherConnected: false,
      ...getCurrentDeviceOrientation(),
      lastError: null,
      checkedAtClient: Date.now(),
    },
    network: {
      isConnected: true,
      lastOfflineMs: null,
      lastOfflineAt: null,
      checkedAtClient: Date.now(),
    },
  }));

  const player = useVideoPlayer(null, (player) => {
    player.loop = false;
    player.muted = true;
    player.timeUpdateEventInterval = 1;
  });

  const markDisplayChanged = useCallback(() => {
    lastDisplayChangedAtRef.current = Date.now();
  }, []);

  const unlockTransition = useCallback(() => {
    isTransitioningRef.current = false;

    if (transitionLockTimerRef.current) {
      clearTimeout(transitionLockTimerRef.current);
      transitionLockTimerRef.current = null;
    }
  }, []);

  const lockTransition = useCallback(
    (reason?: string) => {
      if (isTransitioningRef.current) {
        console.log("[PLAYER] transition already in progress. skip:", reason);
        return false;
      }

      isTransitioningRef.current = true;

      if (transitionLockTimerRef.current) {
        clearTimeout(transitionLockTimerRef.current);
      }

      transitionLockTimerRef.current = setTimeout(() => {
        console.log("[PLAYER] transition lock timeout. force unlock:", reason);
        unlockTransition();
      }, TRANSITION_LOCK_TIMEOUT);

      return true;
    },
    [unlockTransition],
  );

  const clearTimers = useCallback(() => {
    if (imageTimerRef.current) {
      clearTimeout(imageTimerRef.current);
      imageTimerRef.current = null;
    }

    if (videoStartTimerRef.current) {
      clearTimeout(videoStartTimerRef.current);
      videoStartTimerRef.current = null;
    }

    if (nextTimerRef.current) {
      clearTimeout(nextTimerRef.current);
      nextTimerRef.current = null;
    }

    if (pendingImageFallbackTimerRef.current) {
      clearTimeout(pendingImageFallbackTimerRef.current);
      pendingImageFallbackTimerRef.current = null;
    }

    if (singleVideoReplayTimerRef.current) {
      clearTimeout(singleVideoReplayTimerRef.current);
      singleVideoReplayTimerRef.current = null;
    }

    if (frontImageReleaseTimerRef.current) {
      clearTimeout(frontImageReleaseTimerRef.current);
      frontImageReleaseTimerRef.current = null;
    }
  }, []);

  const setImageUrlSafely = useCallback(
    (url: string) => {
      currentImageUrlRef.current = url;
      setCurrentImageUrl(url);

      if (!url) {
        pendingImageRef.current = null;

        if (pendingImageFallbackTimerRef.current) {
          clearTimeout(pendingImageFallbackTimerRef.current);
          pendingImageFallbackTimerRef.current = null;
        }

        activeCrossfadeRef.current = null;
        frontImageOpacityRef.current.stopAnimation();
        frontImageOpacityRef.current.setValue(0);
        setBackImageUrl("");
        setFrontImageUrl("");
        setBackImageFailed(false);
      }

      if (url) {
        markDisplayChanged();
      }
    },
    [markDisplayChanged],
  );

  const setVideoVisibleSafely = useCallback(
    (visible: boolean) => {
      videoVisibleRef.current = visible;
      setVideoVisible(visible);

      if (visible) {
        markDisplayChanged();
      }
    },
    [markDisplayChanged],
  );

  const clearVideo = useCallback(() => {
    isPreparingVideoRef.current = false;
    preparingVideoSeqRef.current = 0;
    activeVideoSeqRef.current = 0;
    videoVisibleRef.current = false;
    setVideoVisible(false);

    // 플레이어에 든 것이 없으면 아무것도 하지 않는다.
    //
    // clearVideo 는 이미지 전환이 끝날 때마다(completeImageTransition) 불린다.
    // 그래서 **이미지만 재생하는 기기에서도 5초마다 player.replace(null) 이
    // 돌고 있었다.** expo-video 가 로그로 직접 경고하는 동작이다.
    //
    //   On iOS `VideoPlayer.replace` loads the asset data synchronously on the
    //   main thread, which can lead to UI freezes ...
    //
    // 실기기 logcat 에서 이 경고가 이미지 전환 때마다 한 번씩,
    // 크로스페이드가 끝나는 지점에 정확히 찍혔다. 전환할 때마다 메인 스레드가
    // 한 번씩 멈춘 셈이다.
    if (!hasVideoSourceRef.current) return;

    hasVideoSourceRef.current = false;

    try {
      player.pause();
    } catch (error) {
      console.log("[PLAYER] video pause failed:", error);
    }

    try {
      player.replace(null);
    } catch (error) {
      console.log("[PLAYER] video clear failed:", error);
    }
  }, [player]);

  const findNextImageIndex = useCallback((fromIndex: number) => {
    const list = contentsRef.current;

    if (!list.length) return null;

    let nextIndex = (fromIndex + 1) % list.length;

    for (let i = 0; i < list.length; i += 1) {
      const item = list[nextIndex];

      if (item?.type === "image" && item.url) {
        return nextIndex;
      }

      nextIndex = (nextIndex + 1) % list.length;
    }

    return null;
  }, []);

  const scheduleIndexChange = useCallback(
    (nextIndex: number, reason?: string) => {
      const list = contentsRef.current;

      if (!list.length) {
        setImageUrlSafely("");
        setVideoVisibleSafely(false);
        setStatus("empty");
        unlockTransition();
        return;
      }

      let safeNextIndex = nextIndex % list.length;

      if (
        list.length > 1 &&
        safeNextIndex === currentIndexRef.current &&
        reason !== "single_content_loop"
      ) {
        safeNextIndex = (safeNextIndex + 1) % list.length;
      }

      // 같은 인덱스로 돌아오는 재시도가 이어지면 간격을 점점 늘린다.
      const willBeSameIndex = safeNextIndex === currentIndexRef.current;

      // 이미지 → 이미지 전환에는 이 대기가 필요 없다.
      //
      // NEXT_DELAY 는 영상 플레이어를 정리할 틈을 주려고 둔 것인데 이미지끼리
      // 넘어갈 때도 그대로 걸렸다. 그래서 **재생 시간이 끝난 뒤 300ms 동안
      // 화면이 완전히 멈춰 있다가** 그제서야 로드·디코딩·페이드가 시작됐다.
      // "멈췄다 → 스르륵"이 반복되니 부드럽게 이어지는 느낌이 나지 않는다.
      const isImageToImage =
        list[currentIndexRef.current]?.type === "image" &&
        list[safeNextIndex]?.type === "image";

      const delayMs = willBeSameIndex
        ? Math.min(
            NEXT_DELAY * 2 ** sameIndexRetryRef.current,
            SAME_INDEX_RETRY_MAX_DELAY,
          )
        : isImageToImage
          ? 0
          : NEXT_DELAY;

      if (willBeSameIndex && sameIndexRetryRef.current > 0) {
        console.log("[PLAYER] same index retry backoff:", {
          retryCount: sameIndexRetryRef.current,
          delayMs,
        });
      }

      nextTimerRef.current = setTimeout(() => {
        // 콘텐츠가 1개뿐이면 (예: 영상 하나짜리 플레이리스트) 다음 인덱스가
        // 지금과 같아진다. 이때 setCurrentIndex 는 같은 값이라 리렌더가 일어나지
        // 않고, currentIndex 에 걸린 재생 이펙트도 다시 돌지 않는다.
        // 영상이 끝난 뒤 아무것도 재생되지 않아 검은 화면으로 멈추던 원인이다.
        // 같은 인덱스로 돌아오는 경우에는 별도 카운터를 올려서 재생을 다시 건다.
        const isSameIndex = safeNextIndex === currentIndexRef.current;

        currentIndexRef.current = safeNextIndex;
        setCurrentIndex(safeNextIndex);

        if (isSameIndex) {
          sameIndexRetryRef.current += 1;
          setReplayTick((tick) => tick + 1);
        } else {
          sameIndexRetryRef.current = 0;
        }
      }, delayMs);
    },
    [setImageUrlSafely, setVideoVisibleSafely, unlockTransition],
  );

  const goNext = useCallback(
    (reason?: string) => {
      const list = contentsRef.current;

      console.log("[PLAYER] next:", reason);

      if (!lockTransition(reason)) return;

      clearTimers();

      if (!list.length) {
        setImageUrlSafely("");
        setVideoVisibleSafely(false);
        setStatus("empty");
        unlockTransition();
        return;
      }

      const nextIndex = (currentIndexRef.current + 1) % list.length;
      scheduleIndexChange(nextIndex, reason);
    },
    [
      clearTimers,
      lockTransition,
      scheduleIndexChange,
      setImageUrlSafely,
      setVideoVisibleSafely,
      unlockTransition,
    ],
  );

  const goNextImage = useCallback(
    (reason?: string) => {
      const list = contentsRef.current;

      console.log("[PLAYER] next image:", reason);

      if (!lockTransition(reason)) return;

      clearTimers();

      if (!list.length) {
        setImageUrlSafely("");
        setVideoVisibleSafely(false);
        setStatus("empty");
        unlockTransition();
        return;
      }

      const nextImageIndex = findNextImageIndex(currentIndexRef.current);

      if (nextImageIndex === null) {
        console.log("[PLAYER] next image not found. fallback to next:", reason);
        scheduleIndexChange(
          (currentIndexRef.current + 1) % list.length,
          reason,
        );
        return;
      }

      scheduleIndexChange(nextImageIndex, reason);
    },
    [
      clearTimers,
      findNextImageIndex,
      lockTransition,
      scheduleIndexChange,
      setImageUrlSafely,
      setVideoVisibleSafely,
      unlockTransition,
    ],
  );

  const prefetchImage = useCallback(
    async (url: string, seq: number, reason: string) => {
      try {
        await withTimeout(
          Image.prefetch(url),
          IMAGE_PREFETCH_TIMEOUT,
          "IMAGE_PREFETCH_TIMEOUT",
        );

        if (playSeqRef.current !== seq) return false;

        return true;
      } catch (error) {
        if (playSeqRef.current !== seq) return false;

        const message = getErrorMessage(error);

        console.log("[PLAYER] image prefetch failed:", {
          reason,
          url,
          message,
        });

        void sendDeviceLog({
          deviceId,
          eventType: "IMAGE_PREFETCH_FAILED",
          level: "warn",
          message,
          url,
          payload: {
            reason,
            currentIndex: currentIndexRef.current,
            contentsLength: contentsRef.current.length,
          },
        });

        return false;
      }
    },
    [deviceId],
  );

  const prefetchNextImage = useCallback(
    (fromIndex: number, seq: number, reason: string) => {
      const list = contentsRef.current;

      if (list.length <= 1) return;

      const nextImageIndex = findNextImageIndex(fromIndex);

      if (nextImageIndex === null) return;

      const nextImage = list[nextImageIndex];

      if (!nextImage?.url) return;

      void prefetchImage(nextImage.url, seq, reason);
    },
    [findNextImageIndex, prefetchImage],
  );

  const startImageDurationTimer = useCallback(
    (durationMs: number, seq: number) => {
      if (imageTimerRef.current) {
        clearTimeout(imageTimerRef.current);
        imageTimerRef.current = null;
      }

      // 콘텐츠가 1장뿐이면 전환할 대상이 없다. 그런데도 타이머를 걸면 같은
      // 이미지를 계속 다시 그리기만 해서 깜빡임이 생기므로 아예 걸지 않는다.
      if (contentsRef.current.length <= 1) {
        console.log("[PLAYER] single image content. skip duration timer");
        return;
      }

      imageTimerRef.current = setTimeout(() => {
        if (playSeqRef.current !== seq) return;
        goNext("image_duration_end");
      }, durationMs);
    },
    [goNext],
  );

  const completeImageTransition = useCallback(
    (url: string, durationMs: number, seq: number) => {
      currentImageUrlRef.current = url;
      setCurrentImageUrl(url);
      markDisplayChanged();

      setBackImageUrl(url);
      setBackImageFailed(false);
      sameIndexRetryRef.current = 0;

      // 앞 레이어는 여기서 내리지 않는다.
      //
      // back 의 source 를 바꾼 직후에는 새 비트맵이 아직 안 붙어 있어서, 이때
      // front 를 같이 없애면 media 의 검은 배경이 몇 프레임 그대로 보인다.
      // 이미지가 바뀔 때마다 깜빡이던 원인이 이것이다.
      // front(같은 이미지, opacity 1)를 잠깐 더 띄워 back 이 그려질 시간을 준다.
      if (frontImageReleaseTimerRef.current) {
        clearTimeout(frontImageReleaseTimerRef.current);
      }

      // 뒤 레이어가 이 이미지를 실제로 그렸는지 확인하고 내린다.
      backImageReadyRef.current = false;

      const releaseStartedAt = Date.now();

      const releaseFrontImage = () => {
        if (playSeqRef.current !== seq) return;

        const waited = Date.now() - releaseStartedAt;

        if (!backImageReadyRef.current && waited < FRONT_IMAGE_RELEASE_MAX) {
          frontImageReleaseTimerRef.current = setTimeout(releaseFrontImage, 80);
          return;
        }

        frontImageReleaseTimerRef.current = null;

        frontImageOpacityRef.current.setValue(0);
        setFrontImageUrl("");
      };

      frontImageReleaseTimerRef.current = setTimeout(
        releaseFrontImage,
        FRONT_IMAGE_RELEASE_DELAY,
      );

      activeContentTypeRef.current = "image";
      isPreparingVideoRef.current = false;
      preparingVideoSeqRef.current = 0;
      activeVideoSeqRef.current = 0;

      setStatus("playing");

      // 영상 → 이미지 전환에서는 VideoView를 먼저 내리면 이미지가 화면에 붙기 전
      // 한 프레임 검정 화면이 보일 수 있다. 이미지를 먼저 반영하고 다음 프레임에 영상 레이어를 내린다.
      if (videoVisibleRef.current) {
        requestAnimationFrame(() => {
          if (playSeqRef.current !== seq) return;

          setVideoVisibleSafely(false);

          setTimeout(() => {
            if (playSeqRef.current !== seq) return;
            clearVideo();
          }, 120);
        });
      } else {
        setVideoVisibleSafely(false);
        clearVideo();
      }

      unlockTransition();

      startImageDurationTimer(durationMs, seq);

      // 현재 이미지가 화면에 올라간 직후, 다음 이미지 1장만 미리 캐시에 올린다.
      // 전환 시점에 네트워크/디코딩 작업이 몰리는 것을 줄이기 위한 lookahead prefetch다.
      requestAnimationFrame(() => {
        if (playSeqRef.current !== seq) return;
        prefetchNextImage(
          currentIndexRef.current,
          seq,
          "lookahead_after_image_commit",
        );
      });
    },
    [
      clearVideo,
      markDisplayChanged,
      prefetchNextImage,
      setVideoVisibleSafely,
      startImageDurationTimer,
      unlockTransition,
    ],
  );

  const commitPendingImage = useCallback(
    (reason: string) => {
      const pending = pendingImageRef.current;

      if (!pending) return;
      if (playSeqRef.current !== pending.seq) return;

      console.log("[PLAYER] commit front image:", {
        reason,
        url: pending.url,
      });

      if (pendingImageFallbackTimerRef.current) {
        clearTimeout(pendingImageFallbackTimerRef.current);
        pendingImageFallbackTimerRef.current = null;
      }

      pendingImageRef.current = null;
      frontImageOpacityRef.current.stopAnimation();

      const hadPreviousImage = !!currentImageUrlRef.current;

      // 페이드를 걸어도 되는 건 **새 이미지가 실제로 준비돼 있을 때뿐**이다.
      // onLoadEnd 를 받았거나(확실), 최소한 prefetch 로 캐시에 올라가 있어야
      // 한다. 둘 다 아닌데 페이드를 걸면 검은 레이어가 화면을 덮는 것이 된다.
      // 그럴 바엔 페이드 없이 바로 교체하는 편이 낫다.
      const canCrossfade = reason === "on_load_end" || pending.prefetched;

      if (!hadPreviousImage || !canCrossfade) {
        completeImageTransition(pending.url, pending.durationMs, pending.seq);
        return;
      }

      frontImageOpacityRef.current.setValue(0);

      activeCrossfadeRef.current = pending;

      Animated.timing(frontImageOpacityRef.current, {
        toValue: 1,
        duration: IMAGE_CROSSFADE_DURATION,
        useNativeDriver: true,
      }).start(({ finished }) => {
        // finished 가 false 여도 seq 가 그대로면 마무리한다.
        //
        // completeImageTransition 은 이 재생 사이클에서 setStatus("playing"),
        // activeContentTypeRef 갱신, unlockTransition, 재생 시간 타이머를
        // **유일하게** 거는 지점이다. 예전에는 `if (!finished) return` 이라,
        // 애니메이션이 중간에 끊기면 그 넷이 통째로 사라졌다. 그 시점엔
        // pendingImageRef 도 폴백 타이머도 이미 비워진 뒤라 재시도 장치가
        // 남지 않았다.
        //
        // 새 재생이 이어져서 끊긴 경우라면 seq 가 이미 바뀌어 아래에서 걸린다.
        if (playSeqRef.current !== pending.seq) return;
        // 같은 seq 안에서 이 페이드가 무효가 된 경우(로드 실패 등)도 거른다.
        if (activeCrossfadeRef.current !== pending) return;

        activeCrossfadeRef.current = null;

        completeImageTransition(pending.url, pending.durationMs, pending.seq);
      });
    },
    [completeImageTransition],
  );

  const handleFrontImageLoaded = useCallback(() => {
    // onLoadEnd 직후 바로 교체하면 일부 Android TV에서 한 프레임 튈 수 있어서
    // 다음 프레임에 크로스페이드를 시작한다(IMAGE_CROSSFADE_DURATION).
    requestAnimationFrame(() => {
      commitPendingImage("on_load_end");
    });
  }, [commitPendingImage]);

  const handleImageError = useCallback(
    (url: string, event: unknown, layer: "back" | "front") => {
      console.log("[PLAYER] image error:", {
        layer,
        url,
        event,
      });

      void sendDeviceLog({
        deviceId,
        eventType: "IMAGE_LOAD_ERROR",
        level: "warn",
        message: "image load failed",
        url,
        payload: {
          layer,
          currentIndex: currentIndexRef.current,
          contentsLength: contentsRef.current.length,
          currentContentType: "image",
        },
      });

      if (layer === "back") {
        // back 레이어는 지금 화면에 보이고 있던 이미지다. 이게 실패하면
        // URL 은 남아 있어도 실제 화면은 비어 있다.
        setBackImageFailed(true);
      }

      if (layer === "front") {
        pendingImageRef.current = null;

        if (pendingImageFallbackTimerRef.current) {
          clearTimeout(pendingImageFallbackTimerRef.current);
          pendingImageFallbackTimerRef.current = null;
        }

        activeCrossfadeRef.current = null;
        frontImageOpacityRef.current.stopAnimation();
        frontImageOpacityRef.current.setValue(0);
        setFrontImageUrl("");
        unlockTransition();
      }

      goNext("image_error");
    },
    [deviceId, goNext, unlockTransition],
  );

  const playImage = useCallback(
    async (item: ContentItem, seq: number) => {
      clearTimers();

      const url = item.url;
      // Number("abc") 는 NaN 이고 Math.max(1, NaN) 도 NaN 이다.
      // 그대로 두면 setTimeout(NaN) = 0ms 라 이미지가 초고속으로 넘어간다.
      const rawDuration = Number(item.duration);
      const duration = Number.isFinite(rawDuration)
        ? rawDuration
        : IMAGE_DURATION_SECONDS;
      const durationMs = Math.max(1, duration) * 1000;

      currentImageDurationMsRef.current = durationMs;

      console.log("[PLAYER] play image:", {
        url,
        duration,
      });

      const prefetched = await prefetchImage(url, seq, "play_image");

      if (playSeqRef.current !== seq) return;

      setStatus("playing");

      pendingImageRef.current = {
        seq,
        url,
        durationMs,
        prefetched,
      };

      if (pendingImageFallbackTimerRef.current) {
        clearTimeout(pendingImageFallbackTimerRef.current);
      }

      // 같은 URL이 반복되거나 특정 Android TV에서 onLoadEnd가 누락되는 경우를
      // 대비한다. 기존 back image는 유지되므로 fallback이 동작해도 검정 화면으로
      // 비우지는 않는다. 캐시에 못 올린 이미지는 더 기다린다
      // (IMAGE_COMMIT_FALLBACK_UNCACHED 주석 참고).
      pendingImageFallbackTimerRef.current = setTimeout(
        () => {
          commitPendingImage("fallback_timeout");
        },
        prefetched
          ? IMAGE_COMMIT_FALLBACK_CACHED
          : IMAGE_COMMIT_FALLBACK_UNCACHED,
      );

      activeCrossfadeRef.current = null;
      frontImageOpacityRef.current.stopAnimation();
      frontImageOpacityRef.current.setValue(0);
      setFrontImageUrl(url);
    },
    [clearTimers, commitPendingImage, prefetchImage],
  );

  const playVideo = useCallback(
    async (item: ContentItem, seq: number) => {
      clearTimers();

      const url = item.url;

      console.log("[PLAYER] play video:", url);

      // 콘텐츠가 1개뿐이면 네이티브 loop 로 반복 재생한다. 전환으로 처리하면
      // 매 회차마다 플레이어를 다시 세팅하느라 화면이 깜빡인다.
      try {
        player.loop = contentsRef.current.length <= 1;
      } catch (error) {
        console.log("[PLAYER] set loop failed:", error);
      }

      activeContentTypeRef.current = "video";
      // 정지 감시 기준을 새로 잡는다. 아직 첫 timeUpdate 가 오기 전이므로
      // 진행 시각은 0 으로 두고(워치독이 건너뛴다), playingChange 에서 건다.
      lastVideoPositionRef.current = -1;
      lastVideoProgressAtRef.current = 0;
      isPreparingVideoRef.current = true;
      preparingVideoSeqRef.current = seq;
      activeVideoSeqRef.current = 0;

      setStatus("playing");
      setVideoVisibleSafely(false);

      try {
        try {
          player.pause();
        } catch (error) {
          console.log("[PLAYER] video pause before replace failed:", error);
        }

        videoStartTimerRef.current = setTimeout(() => {
          if (playSeqRef.current !== seq) return;
          if (!isPreparingVideoRef.current) return;

          console.log("[PLAYER] video start timeout:", url);

          isPreparingVideoRef.current = false;
          preparingVideoSeqRef.current = 0;
          setVideoVisibleSafely(false);

          void sendDeviceLog({
            deviceId,
            eventType: "VIDEO_START_TIMEOUT",
            level: "warn",
            message: "video did not start within timeout",
            url,
            payload: {
              currentIndex: currentIndexRef.current,
              contentsLength: contentsRef.current.length,
              currentContentType: "video",
            },
          });

          registerVideoFailureRef.current(
            "VIDEO_START_TIMEOUT",
            url,
            "video did not start within timeout",
          );

          unlockTransition();
          goNextImage("video_start_timeout");
        }, VIDEO_START_TIMEOUT);

        // 여기서부터 플레이어가 무언가를 들고 있다. 실패해도 마찬가지이므로
        // await 앞에서 표시한다. (clearVideo 가 건너뛰지 않게)
        hasVideoSourceRef.current = true;

        // S3 에서 매번 새로 받지 않고 기기에 받아둔 파일로 튼다.
        // 같은 영상을 하루에도 수십 번 돌리는데 그때마다 전체를 내려받고
        // 있었다. 캐시는 expo-video 가 기본 1GB LRU 로 들고 있고, 키에
        // SecureRandom 접두사가 있어 URL 이 바뀌면 다른 파일로 잡힌다.
        await player.replaceAsync({
          uri: url,
          useCaching: true,
        });

        if (playSeqRef.current !== seq) return;

        player.muted = true;
        // 콘텐츠가 1개뿐이면 네이티브 loop 로 반복한다.
        // replaceAsync 가 플레이어 설정을 초기화할 수 있어 여기서 다시 지정한다.
        // (이 줄이 loop = false 로 고정돼 있어서, 앞에서 켜둔 loop 가
        //  매번 되돌려지고 영상 1개짜리 플레이리스트가 검은 화면으로 멈췄다)
        player.loop = contentsRef.current.length <= 1;
        player.play();

        prefetchNextImage(currentIndexRef.current, seq, "video_next_image");

        console.log("[PLAYER] video play called:", url);
      } catch (error) {
        if (playSeqRef.current !== seq) return;

        isPreparingVideoRef.current = false;
        preparingVideoSeqRef.current = 0;
        setVideoVisibleSafely(false);

        const message = getErrorMessage(error);

        console.log("[PLAYER] video error:", message);

        void sendDeviceLog({
          deviceId,
          eventType: "VIDEO_STATUS_ERROR",
          level: "error",
          message,
          url,
          payload: {
            currentIndex: currentIndexRef.current,
            contentsLength: contentsRef.current.length,
            currentContentType: "video",
          },
        });

        registerVideoFailureRef.current("VIDEO_LOAD_ERROR", url, message);

        unlockTransition();
        goNextImage("video_error");
      }
    },
    [
      clearTimers,
      deviceId,
      goNextImage,
      player,
      prefetchNextImage,
      setVideoVisibleSafely,
      unlockTransition,
    ],
  );

  const playCurrent = useCallback(() => {
    const list = contentsRef.current;

    clearTimers();

    if (!list.length) {
      setImageUrlSafely("");
      setVideoVisibleSafely(false);
      setStatus("empty");
      unlockTransition();
      return;
    }

    const safeIndex =
      currentIndexRef.current >= list.length ? 0 : currentIndexRef.current;

    currentIndexRef.current = safeIndex;
    setCurrentIndex(safeIndex);

    const item = list[safeIndex];

    if (!item || !item.url) {
      goNext("empty_url");
      return;
    }

    const seq = playSeqRef.current + 1;
    playSeqRef.current = seq;

    if (item.type === "video") {
      void playVideo(item, seq);
      return;
    }

    void playImage(item, seq);
  }, [
    clearTimers,
    goNext,
    playImage,
    playVideo,
    setImageUrlSafely,
    setVideoVisibleSafely,
    unlockTransition,
  ]);

  /**
   * 재생 목록을 실제 화면에 반영한다.
   *
   * 조회(loadPlaylist)와 편성 재평가가 **같은 경로**를 쓰도록 떼어냈다.
   * 두 곳에 같은 로직을 복사해두면 한쪽만 고쳐져서 "새로고침으로는 바뀌는데
   * 시간이 지나면 안 바뀐다" 같은 증상이 난다.
   */
  const applyContents = useCallback(
    (
      nextContents: ContentItem[],
      options: {
        reason?: string;
        isInitialLoad: boolean;
        hasExistingContents: boolean;
        /** 목록이 같아도 처음부터 다시 재생한다 (어드민 새로고침) */
        forceReplay?: boolean;
      },
    ) => {
      const { reason, isInitialLoad, hasExistingContents, forceReplay } =
        options;

      if (!nextContents.length) {
        void sendDeviceLog({
          deviceId,
          eventType: "PLAYLIST_EMPTY",
          level: "warn",
          message: "playlist is empty",
          payload: {
            reason,
          },
        });

        if (isInitialLoad || !hasExistingContents) {
          contentsRef.current = [];
          setContents([]);
          setHasVideoContent(false);
          setStatus("empty");
        }

        return;
      }

      // 어드민에서 콘텐츠를 바꾸고 새로고침을 눌러도, 지금까지는 목록만 조용히
      // 교체되고 화면은 "현재 콘텐츠가 끝날 때"까지 그대로였다. 콘텐츠가 1개인
      // 플레이리스트에서는 끝나는 시점이 없어서 사실상 영영 반영되지 않았다.
      // 목록이 실제로 바뀐 경우에는 처음부터 다시 재생해서 즉시 반영한다.
      const nextSignature = getContentsSignature(nextContents);

      const isChanged = nextSignature !== contentsSignatureRef.current;

      contentsSignatureRef.current = nextSignature;
      contentsRef.current = nextContents;
      setContents(nextContents);
      setHasVideoContent(
        nextContents.some((content) => content.type === "video"),
      );

      if (isInitialLoad || !hasExistingContents) {
        currentIndexRef.current = 0;
        setCurrentIndex(0);
        setStatus("playing");
        return;
      }

      // 목록이 같아도 새로고침은 재생을 다시 걸어야 한다.
      //
      // 예전에는 여기서 그냥 돌아갔다. status 가 이미 "playing" 이면
      // setStatus 도 값이 같아 리렌더가 없고, 재생 이펙트의 deps 중 아무것도
      // 바뀌지 않아 **재생 루프에 손끝 하나 닿지 않았다.** 화면이 멈췄을 때
      // 관리자가 제일 먼저 누르는 버튼이 새로고침인데 그게 아무 일도 하지
      // 않았다는 뜻이다. 실제 복구는 앱 재시작이나 재부팅뿐이었다.
      if (!isChanged && !forceReplay) {
        console.log("[PLAYER] playlist unchanged. keep playing");
        setStatus("playing");
        return;
      }

      playSeqRef.current += 1;

      clearTimers();
      clearVideo();
      setVideoVisibleSafely(false);
      unlockTransition();

      currentIndexRef.current = 0;
      setCurrentIndex(0);
      setStatus("playing");

      // 인덱스가 이미 0이면 setCurrentIndex 만으로는 재생 이펙트가 돌지 않는다.
      setReplayTick((tick) => tick + 1);

      void sendDeviceLog({
        deviceId,
        eventType: "PLAYLIST_REFRESH_APPLIED",
        level: "info",
        message: "playlist changed. restarted from the first content",
        payload: {
          reason,
          contentsLength: nextContents.length,
        },
      });
    },
    [
      clearTimers,
      clearVideo,
      deviceId,
      setVideoVisibleSafely,
      unlockTransition,
    ],
  );

  /**
   * 지금 이 시각에 재생해야 할 콘텐츠 목록.
   *
   * `null` 을 돌려주면 **"아무것도 하지 말라"** 는 뜻이다. 지금 나오는 걸
   * 그대로 두라는 신호이지 빈 목록이 아니다. 이 둘을 섞으면 화면이 꺼진다.
   */
  const selectContentsForNow = useCallback(
    (buckets: PlaylistBucket[], now: Date) => {
      if (!SCHEDULE_ENABLED) {
        return flattenPlaylistBuckets(buckets);
      }

      const assigned = Array.from(
        new Set(
          buckets
            .map((bucket) => bucket.playlistId)
            .filter((id) => Number.isFinite(id)),
        ),
      );

      // 배정 자체를 못 읽었으면 편성을 적용할 근거가 없다. 원본 그대로.
      if (!assigned.length) {
        return flattenPlaylistBuckets(buckets);
      }

      const resolution = resolveActivePlaylistIds(
        scheduleEntriesRef.current,
        assigned,
        now,
      );

      // 편성상 지금 틀 게 없는 경우. 기본값은 "직전 재생 유지".
      if (resolution.reason === "empty") {
        if (KEEP_PLAYING_WHEN_SCHEDULE_EMPTY) {
          return null;
        }

        return [];
      }

      return flattenPlaylistBuckets(buckets, resolution.playlistIds);
    },
    [],
  );

  const loadPlaylist = useCallback(
    async (reason?: string) => {
      const isInitialLoad = reason === "mount";
      const hasExistingContents = contentsRef.current.length > 0;

      console.log("[PLAYER] load playlist:", {
        reason,
        isInitialLoad,
        hasExistingContents,
      });

      if (isInitialLoad || !hasExistingContents) {
        playSeqRef.current += 1;

        clearTimers();
        clearVideo();

        // 진행 중이던 전환이 있으면 락을 남기고 간다. 여기서 풀지 않으면
        // TRANSITION_LOCK_TIMEOUT(12초)이 유일한 탈출구가 되고, 그동안
        // goNext 가 통째로 무시된다.
        unlockTransition();

        setVideoVisibleSafely(false);
        setImageUrlSafely("");
        setStatus("loading");
      }

      setErrorMessage("");

      try {
        const response = await fetchDevices(token);
        const buckets = extractPlaylistBucketsForDevice(response, deviceId);

        playlistBucketsRef.current = buckets;

        // 판정에 "무엇이 배정돼 있는가"가 필요하다.
        //
        // try 로 감싸는 이유: 이 줄은 loadPlaylist 의 try 블록 안에 있어서,
        // 여기서 예외가 나면 바깥 catch 로 떨어져 **재생 목록 갱신이 통째로
        // 취소되고 error 상태까지 갈 수 있다.** 편성 때문에 재생이 멈추는 일은
        // 없어야 하므로 실패해도 조용히 넘긴다.
        try {
          assignedPlaylistIdsRef.current = extractDevicePlaylistIds(
            response,
            deviceId,
          );
        } catch (shadowError) {
          console.log(
            "[SCHEDULE_SHADOW] collect assigned failed:",
            shadowError,
          );
        }

        // 편성 판정이 어떤 이유로든 던지면 편성을 끈 것과 같이 처리한다.
        // 조회는 성공했는데 판정 하나 때문에 재생이 멈추면 안 된다.
        let nextContents: ContentItem[] | null;

        try {
          nextContents = selectContentsForNow(buckets, new Date());
        } catch (scheduleError) {
          console.log("[SCHEDULE] select failed:", scheduleError);
          nextContents = flattenPlaylistBuckets(buckets);
        }

        // null = "지금 나오는 걸 그대로 두라". 조회 자체는 성공했으므로
        // 오류 상태로 만들지 않는다.
        if (nextContents === null) {
          // 부팅 직후처럼 유지할 재생이 없으면 "playing" 으로 두면 안 된다.
          // 재생 이펙트가 빈 목록을 만나 곧바로 "empty" 로 떨어지고, 5분 뒤
          // 재시도에서 같은 일이 반복돼 화면이 계속 깜빡인다. 바로 "empty" 로
          // 보내 안내 화면을 띄우는 편이 정직하고 조용하다.
          setStatus(contentsRef.current.length > 0 ? "playing" : "empty");
          return;
        }

        applyContents(nextContents, {
          reason,
          isInitialLoad,
          hasExistingContents,
          // 사람이 명시적으로 요청한 새로고침은 목록이 같아도 다시 건다.
          forceReplay: reason === "pusher_refresh",
        });
      } catch (error) {
        const message = getErrorMessage(error);

        console.log("[PLAYER] load playlist failed:", message);

        setErrorMessage(message);

        if (isInitialLoad || !hasExistingContents) {
          setStatus("error");
        } else {
          setStatus("playing");
        }

        void sendDeviceLog({
          deviceId,
          eventType: "PLAYLIST_FETCH_ERROR",
          level: "error",
          message,
          payload: {
            reason,
            keptExistingPlayback: hasExistingContents && !isInitialLoad,
          },
        });
      }
    },
    [
      applyContents,
      clearTimers,
      clearVideo,
      deviceId,
      selectContentsForNow,
      setImageUrlSafely,
      setVideoVisibleSafely,
      token,
      unlockTransition,
    ],
  );

  const updateQuberStatus = useCallback(
    async (
      reason: string,
      options?: {
        eventData?: unknown;
        commandResult?: unknown;
        lastCommand?: string;
      },
    ) => {
      const baseStatus = getCurrentStatusPayloadRef.current(reason);

      try {
        const quberStatus = await readQuberDeviceStatus();

        await updateDeviceStatus({
          ...baseStatus,
          quber: {
            ...quberStatus.quber,
            lastCommand: options?.lastCommand || quberStatus.quber.lastCommand,
            lastCommandResult:
              options && "commandResult" in options
                ? options.commandResult
                : quberStatus.quber.lastCommandResult,
          },
          // baseStatus.network 에는 앱이 항상 알고 있는 연결 상태가,
          // quberStatus.network 에는 셋탑박스가 보고한 연결 타입/SSID 가 들어 있다.
          // 통째로 덮어쓰면 연결 상태가 사라지므로 병합한다.
          network: {
            ...baseStatus.network,
            ...quberStatus.network,
          },
          payload: {
            eventData: options?.eventData,
            rawQuberStatus: quberStatus.raw,
            commandResult: options?.commandResult,
          },
        });

        void sendDeviceLog({
          deviceId,
          eventType: "QUBER_STATUS_READ",
          level: "info",
          message: "Quber status updated",
          payload: {
            reason,
            eventData: options?.eventData,
            quber: quberStatus.quber,
            network: quberStatus.network,
          },
        });
      } catch (error) {
        const message = getErrorMessage(error);

        console.log("[QUBER] status update failed:", message);

        await updateDeviceStatus({
          ...baseStatus,
          quber: {
            lastCommand: options?.lastCommand || "READ_STATUS",
            lastCommandResult:
              options && "commandResult" in options
                ? options.commandResult
                : null,
            lastError: message,
          },
          network: {
            ...baseStatus.network,
            connectType: null,
            wifiSsid: null,
            lastError: message,
          },
          payload: {
            eventData: options?.eventData,
            commandResult: options?.commandResult,
            quberError: message,
          },
        });

        void sendDeviceLog({
          deviceId,
          eventType: "QUBER_STATUS_READ_FAILED",
          level: "warn",
          message,
          payload: {
            reason,
            eventData: options?.eventData,
          },
        });
      }
    },
    [deviceId],
  );

  const handleStatusRequest = useCallback(
    async (eventData?: unknown) => {
      console.log("[PUSHER] status_request received:", eventData);

      void sendDeviceLog({
        deviceId,
        eventType: "STATUS_REQUEST_RECEIVED",
        level: "info",
        message: "status request received from admin",
        payload: {
          eventData,
        },
      });

      await updateQuberStatus("STATUS_REQUEST_RECEIVED", {
        eventData,
        lastCommand: "READ_STATUS",
      });
    },
    [deviceId, updateQuberStatus],
  );

  const checkAndApplyUpdate = useCallback(
    async (reason: string, eventData?: unknown) => {
      console.log("[UPDATES] check requested:", {
        reason,
        eventData,
      });

      if (isCheckingUpdateRef.current) {
        console.log("[UPDATES] already checking. skip");
        return;
      }

      isCheckingUpdateRef.current = true;

      try {
        if (__DEV__) {
          console.log("[UPDATES] skip in dev");
          return;
        }

        if (!Updates.isEnabled) {
          console.log("[UPDATES] disabled");

          await sendDeviceLog({
            deviceId,
            eventType: "UPDATE_CHECK_FAILED",
            level: "warn",
            message: "expo updates disabled",
            payload: {
              reason,
              eventData,
              channel: Updates.channel,
              runtimeVersion: Updates.runtimeVersion,
              updateId: Updates.updateId,
              isEmbeddedLaunch: Updates.isEmbeddedLaunch,
            },
          });

          return;
        }

        await sendDeviceLog({
          deviceId,
          eventType: "UPDATE_CHECK_REQUESTED",
          level: "info",
          message: "update check requested",
          payload: {
            reason,
            eventData,
            channel: Updates.channel,
            runtimeVersion: Updates.runtimeVersion,
            updateId: Updates.updateId,
            isEmbeddedLaunch: Updates.isEmbeddedLaunch,
          },
        });

        const update = await Updates.checkForUpdateAsync();

        if (!update.isAvailable) {
          await sendDeviceLog({
            deviceId,
            eventType: "UPDATE_NOT_AVAILABLE",
            level: "info",
            message: "no update available",
            payload: {
              reason,
              eventData,
              channel: Updates.channel,
              runtimeVersion: Updates.runtimeVersion,
              updateId: Updates.updateId,
              isEmbeddedLaunch: Updates.isEmbeddedLaunch,
            },
          });

          return;
        }

        await sendDeviceLog({
          deviceId,
          eventType: "UPDATE_AVAILABLE",
          level: "info",
          message: "update available. fetching update",
          payload: {
            reason,
            eventData,
            channel: Updates.channel,
            runtimeVersion: Updates.runtimeVersion,
            currentUpdateId: Updates.updateId,
            isEmbeddedLaunch: Updates.isEmbeddedLaunch,
          },
        });

        const fetchResult = await Updates.fetchUpdateAsync();

        await sendDeviceLog({
          deviceId,
          eventType: "UPDATE_FETCHED",
          level: "info",
          message: fetchResult.isNew
            ? "update fetched. reloading app"
            : "update fetch completed. no new update to apply",
          payload: {
            reason,
            eventData,
            isNew: fetchResult.isNew,
            channel: Updates.channel,
            runtimeVersion: Updates.runtimeVersion,
            previousUpdateId: Updates.updateId,
            isEmbeddedLaunch: Updates.isEmbeddedLaunch,
          },
        });

        if (fetchResult.isNew) {
          await Updates.reloadAsync();
        }
      } catch (error) {
        const message = getErrorMessage(error);

        console.log("[UPDATES] check/apply failed:", message);

        await sendDeviceLog({
          deviceId,
          eventType: "UPDATE_CHECK_FAILED",
          level: "warn",
          message,
          payload: {
            reason,
            eventData,
            channel: Updates.channel,
            runtimeVersion: Updates.runtimeVersion,
            updateId: Updates.updateId,
            isEmbeddedLaunch: Updates.isEmbeddedLaunch,
          },
        });
      } finally {
        isCheckingUpdateRef.current = false;
      }
    },
    [deviceId],
  );

  const reloadAppSafely = useCallback(
    async (eventData: unknown, trigger: string = "admin") => {
      await sendDeviceLog({
        deviceId,
        eventType: "QUBER_COMMAND_RECEIVED",
        level: "info",
        message: `app reload requested from ${trigger}`,
        payload: {
          trigger,
          eventData,
          updatesEnabled: Updates.isEnabled,
          channel: Updates.channel,
          runtimeVersion: Updates.runtimeVersion,
          updateId: Updates.updateId,
          isEmbeddedLaunch: Updates.isEmbeddedLaunch,
        },
      });

      try {
        if (Updates.isEnabled) {
          console.log("[NATIVE COMMAND] reload-app: Updates.reloadAsync");
          await Updates.reloadAsync();
          return;
        }

        console.log("[NATIVE COMMAND] reload-app skipped: updates disabled");
      } catch (error) {
        console.log(
          "[NATIVE COMMAND] reload-app failed:",
          getErrorMessage(error),
        );
      }

      console.log("[NATIVE COMMAND] reload-app fallback: load playlist");
      await loadPlaylistRef.current("native_reload_app_fallback");
    },
    [deviceId],
  );

  // 영상 재생 실패를 기록하고, 짧은 시간 안에 반복되면 앱을 자동 재시작한다.
  // (관리자의 "앱 재시작" 버튼과 완전히 동일한 경로를 사용한다)
  const registerVideoFailure = useCallback(
    (eventType: string, url: string, message: string) => {
      const now = Date.now();
      const network = networkStateRef.current;

      // 자동 재시작으로 이어지지 않는 사유는 카운트하지 않는다.
      // (로그는 호출한 쪽에서 이미 남긴다)
      if (!VIDEO_AUTO_RELOAD_EVENT_TYPES.has(eventType)) {
        console.log(
          "[PLAYER] video failure not counted for auto reload:",
          eventType,
        );

        return;
      }

      // 랜선/Wi-Fi 자체가 끊긴 동안의 실패는 앱을 재시작해도 해결되지 않고,
      // 재시작 직후 재생목록 로딩까지 실패할 수 있어 오히려 손해다.
      // (재시작해봤자 또 실패 → 10분마다 재시작이 반복된다)
      // 그래서 카운트에서 제외한다. 이 구간에는 서버로 로그를 보낼 수도 없으므로
      // 기기 로그만 남기고, 복구되면 NETWORK_RECOVERED 로 한 번에 요약한다.
      if (!network.isConnected) {
        videoFailureTimesRef.current = [];

        console.log("[PLAYER] video failure ignored while offline:", eventType);

        return;
      }

      const recentFailures = [...videoFailureTimesRef.current, now].filter(
        (time) => now - time <= VIDEO_FAILURE_WINDOW_MS,
      );

      videoFailureTimesRef.current = recentFailures;

      console.log(
        `[PLAYER] video failure recorded (${recentFailures.length}/${VIDEO_FAILURE_THRESHOLD}):`,
        eventType,
      );

      if (recentFailures.length < VIDEO_FAILURE_THRESHOLD) return;
      if (isAutoReloadingRef.current) return;

      const sinceLastReloadMs = now - lastVideoAutoReloadAtRef.current;

      if (
        lastVideoAutoReloadAtRef.current &&
        sinceLastReloadMs < VIDEO_AUTO_RELOAD_COOLDOWN_MS
      ) {
        // 쿨다운 중이면 카운트를 비워서, 다음 재시작 판단은 실패가 다시
        // 임계값만큼 쌓였을 때만 하도록 한다(로그/재시작 폭주 방지).
        videoFailureTimesRef.current = [];

        console.log("[PLAYER] auto reload skipped by cooldown");

        void sendDeviceLog({
          deviceId,
          eventType: "VIDEO_AUTO_RELOAD_SKIPPED",
          level: "warn",
          message: "auto reload skipped by cooldown",
          url,
          payload: {
            lastEventType: eventType,
            failureCount: recentFailures.length,
            sinceLastReloadMs,
            cooldownMs: VIDEO_AUTO_RELOAD_COOLDOWN_MS,
            network,
          },
        });

        return;
      }

      if (autoReloadCountTodayRef.current >= VIDEO_AUTO_RELOAD_MAX_PER_DAY) {
        videoFailureTimesRef.current = [];

        console.log("[PLAYER] auto reload skipped by daily cap");

        void sendDeviceLog({
          deviceId,
          eventType: "VIDEO_AUTO_RELOAD_SKIPPED",
          level: "warn",
          message: "auto reload skipped by daily cap",
          url,
          payload: {
            lastEventType: eventType,
            countToday: autoReloadCountTodayRef.current,
            maxPerDay: VIDEO_AUTO_RELOAD_MAX_PER_DAY,
          },
        });

        return;
      }

      isAutoReloadingRef.current = true;
      lastVideoAutoReloadAtRef.current = now;
      autoReloadCountTodayRef.current += 1;
      videoFailureTimesRef.current = [];

      void (async () => {
        try {
          // 재시작하면 이 값이 메모리에서 사라지므로 디스크에 먼저 남긴다.
          // await 없이 보내면 reloadAsync 가 먼저 실행돼 저장이 유실될 수 있고,
          // 그러면 재시작 후 쿨다운이 0으로 초기화돼 재시작이 빠르게 반복된다.
          const saved = await saveVideoAutoReloadState(
            now,
            autoReloadCountTodayRef.current,
          );

          // 저장에 실패했으면 **재시작하지 않는다.**
          //
          // 저장이 안 된 채 재시작하면 쿨다운도 일일 상한도 0 으로 돌아가
          // 무한 재시작 루프가 된다. 화면이 계속 부팅 중인 기기가 되는 것보다,
          // 지금 나오는 것을 그대로 둔 채 사람을 부르는 편이 낫다.
          // 어드민 진단 화면이 이 로그를 "복구 포기"로 읽는다.
          if (!saved) {
            isAutoReloadingRef.current = false;

            await sendDeviceLog({
              deviceId,
              eventType: "VIDEO_AUTO_RELOAD_SKIPPED",
              level: "warn",
              message:
                "auto reload skipped. failed to persist reload state (would loop)",
              url,
              payload: {
                lastEventType: eventType,
                failureCount: recentFailures.length,
              },
            });

            return;
          }
          await sendDeviceLog({
            deviceId,
            eventType: "VIDEO_AUTO_RELOAD",
            level: "error",
            message: `video failed ${recentFailures.length} times within ${Math.round(
              VIDEO_FAILURE_WINDOW_MS / 60000,
            )} minutes. restarting app automatically`,
            url,
            payload: {
              lastEventType: eventType,
              lastMessage: message,
              failureCount: recentFailures.length,
              windowMs: VIDEO_FAILURE_WINDOW_MS,
              network,
              currentIndex: currentIndexRef.current,
              contentsLength: contentsRef.current.length,
            },
          });

          await reloadAppSafely(
            {
              source: "auto_video_failure",
              lastEventType: eventType,
              failureCount: recentFailures.length,
            },
            "auto_video_failure",
          );
        } catch (error) {
          console.log("[PLAYER] auto reload failed:", getErrorMessage(error));
        } finally {
          isAutoReloadingRef.current = false;
        }
      })();
    },
    [deviceId, reloadAppSafely],
  );

  const handleNativeCommand = useCallback(
    async (eventName: string, eventData: unknown, channelName: string) => {
      const command = normalizeNativeCommand(eventName, eventData);

      console.log("[NATIVE COMMAND] received:", {
        command,
        eventName,
        channelName,
        eventData,
      });

      void sendDeviceLog({
        deviceId,
        eventType: "QUBER_COMMAND_RECEIVED",
        level: "info",
        message: command,
        payload: {
          eventName,
          channelName,
          eventData,
        },
      });

      try {
        switch (command) {
          case "tv-on": {
            // 예전에는 여기서 scheduleTvWakeupInMinutes(3) 으로 213004 에
            // "3분 뒤 켜기" 항목 1개만 보냈다. 213004 는 요일별 스케줄 설정
            // 명령이고 어드민 스케줄 화면은 7일치를 한 번에 보내므로,
            // 1개만 보내면 셋탑박스에 저장된 주간 스케줄이 통째로 덮어써질
            // 위험이 있다. 게다가 "지금 켜기"가 아니라 "3분 뒤 켜기"라서
            // 버튼을 눌러도 아무 일도 안 일어나는 것처럼 보인다.
            // 그래서 TV ON 은 HDMI 출력 + CEC 전원만 다룬다.
            const hdmiResult = await setHdmiOutputOn();
            const tvOnResult = await turnTvOnByCec();
            const diagnostics = await readDisplayDiagnostics();

            await updateQuberStatus("NATIVE_COMMAND_TV_ON", {
              eventData,
              lastCommand: "TV_ON",
              commandResult: {
                hdmiResult,
                tvOnResult: parseQuberResponse(tvOnResult),
                tvOnResultCode: getQuberResultCode(tvOnResult),
                diagnostics,
              },
            });

            return;
          }

          case "tv-off": {
            const powerOffResult = await turnTvStandbyByCec();

            await updateQuberStatus("NATIVE_COMMAND_POWER_OFF", {
              eventData,
              lastCommand: "POWER_OFF",
              commandResult: parseQuberResponse(powerOffResult),
            });

            return;
          }

          case "reboot": {
            const rebootResult = await rebootSetTopBox();

            await sendDeviceLog({
              deviceId,
              eventType: "QUBER_COMMAND_RECEIVED",
              level: "info",
              message: "set-top reboot requested",
              payload: {
                eventData,
                rebootResult: parseQuberResponse(rebootResult),
              },
            });

            return;
          }

          case "reload-app": {
            await reloadAppSafely(eventData);
            return;
          }

          case "check-update": {
            await checkAndApplyUpdateRef.current(
              "native_check_update",
              eventData,
            );
            return;
          }

          case "reapply-autorun": {
            const autoRunResult = await setupAutoRun();

            await updateQuberStatus("NATIVE_COMMAND_REAPPLY_AUTORUN", {
              eventData,
              lastCommand: "REAPPLY_AUTORUN",
              commandResult: autoRunResult,
            });

            return;
          }

          case "set-schedule": {
            const rawSchedule =
              eventData && typeof eventData === "object"
                ? (eventData as Record<string, unknown>).schedule
                : undefined;

            const schedule = Array.isArray(rawSchedule) ? rawSchedule : [];

            // 빈 배열을 그대로 213004 로 보내면 셋탑박스의 기존 스케줄이
            // 통째로 지워질 수 있다. 어드민 정상 경로는 항상 7일치를 보내므로
            // 비어 있으면 잘못된 요청으로 보고 실행하지 않는다.
            if (!schedule.length) {
              console.log("[QUBER] set-schedule skipped: empty schedule");

              void sendDeviceLog({
                deviceId,
                eventType: "QUBER_COMMAND_FAILED",
                level: "warn",
                message: "set-schedule ignored because schedule is empty",
                payload: { eventData },
              });

              break;
            }

            const setResult = await setStbSchedule(schedule);
            const readResult = await readStbSchedule();

            await updateQuberStatus("NATIVE_COMMAND_SET_SCHEDULE", {
              eventData,
              lastCommand: "SET_SCHEDULE",
              commandResult: {
                setResult: parseQuberResponse(setResult),
                readResult: parseQuberResponse(readResult),
              },
            });

            return;
          }

          case "read-schedule": {
            const readResult = await readStbSchedule();

            await updateQuberStatus("NATIVE_COMMAND_READ_SCHEDULE", {
              eventData,
              lastCommand: "READ_SCHEDULE",
              commandResult: parseQuberResponse(readResult),
            });

            return;
          }

          default:
            console.log("[NATIVE COMMAND] unknown command:", command);

            await sendDeviceLog({
              deviceId,
              eventType: "QUBER_COMMAND_FAILED",
              level: "warn",
              message: command,
              payload: {
                eventName,
                channelName,
                eventData,
              },
            });
        }
      } catch (error) {
        const message = getErrorMessage(error);

        console.log("[NATIVE COMMAND] failed:", {
          command,
          message,
        });

        await sendDeviceLog({
          deviceId,
          eventType: "QUBER_COMMAND_FAILED",
          level: "warn",
          message,
          payload: {
            command,
            eventName,
            channelName,
            eventData,
          },
        });

        await updateDeviceStatus({
          ...getCurrentStatusPayloadRef.current("NATIVE_COMMAND_ERROR"),
          quber: {
            lastCommand: command,
            lastCommandResult: {
              error: message,
            },
          },
          payload: {
            eventData,
            command,
            error: message,
          },
        });
      }
    },
    [deviceId, reloadAppSafely, updateQuberStatus],
  );

  useEffect(() => {
    loadPlaylistRef.current = loadPlaylist;
  }, [loadPlaylist]);

  useEffect(() => {
    registerVideoFailureRef.current = registerVideoFailure;
  }, [registerVideoFailure]);

  // 자동 재시작 쿨다운을 재시작 이후에도 유지하기 위해, 디스크에 남겨둔
  // 마지막 자동 재시작 시각을 부팅 시 한 번 읽어온다.
  useEffect(() => {
    let cancelled = false;

    void (async () => {
      const saved = await getVideoAutoReloadState();

      if (cancelled) return;

      lastVideoAutoReloadAtRef.current = saved.at;
      autoReloadCountTodayRef.current = saved.count;

      if (!saved.at && !saved.count) return;

      console.log("[PLAYER] restored video auto reload state:", {
        at: saved.at ? new Date(saved.at).toISOString() : null,
        countToday: saved.count,
      });
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  // 네트워크 연결 상태 관찰. 값이 안 들어오는 상황에서도 자동 복구가 막히지
  // 않도록 초기값은 "연결됨"으로 두고, 명확히 끊긴 경우에만 오프라인으로 본다.
  useEffect(() => {
    // netinfo 네이티브 모듈이 설치된 APK에 포함돼 있지 않은 기기가 있을
    // 가능성에 대비해 전체를 try/catch로 감싼다. 여기서 예외가 나더라도
    // 네트워크 상태는 기본값("연결됨")으로 유지되고 재생 로직은 그대로
    // 동작해야 한다(무인 운영 기기에서 화면이 죽는 것이 가장 큰 리스크).
    let unsubscribe: (() => void) | null = null;

    try {
      unsubscribe = NetInfo.addEventListener((state) => {
        const previous = networkStateRef.current;
        const isConnected = state.isConnected !== false;

        if (previous.isConnected === isConnected) return;

        if (!isConnected) {
          networkStateRef.current = {
            ...previous,
            isConnected: false,
            offlineSince: Date.now(),
          };

          setIsOffline(true);

          // 끊긴 동안에는 서버로 로그를 보낼 수 없다. 기기 로그만 남긴다.
          console.log("[PLAYER] network disconnected");

          return;
        }

        const offlineMs = previous.offlineSince
          ? Date.now() - previous.offlineSince
          : 0;

        networkStateRef.current = {
          isConnected: true,
          offlineSince: 0,
          lastOfflineMs: offlineMs,
          lastOfflineAt: Date.now(),
        };

        setIsOffline(false);

        console.log("[PLAYER] network reconnected:", { offlineMs });

        // 끊긴 동안 Pusher 웹소켓도 같이 끊긴다. 다시 붙여주지 않으면
        // 어드민 명령이 영영 도착하지 않는다.
        void reconnectPusherRef.current("network_recovered");

        // 오프라인 동안 실패해서 멈춰 있던 재생을 다시 시작한다.
        //
        // 주의: 콘텐츠 목록이 비어 있는 상태에서 playCurrent 를 부르면
        // status 가 "empty" 로 바뀌고, "empty" 에는 자동 재조회 경로가 없어서
        // 관리자가 손을 대기 전까지 "재생할 콘텐츠가 없습니다" 화면에 갇힌다.
        // 부팅 직후 네트워크가 늦게 붙는 기기에서 실제로 발생할 수 있는 조합이라,
        // 목록이 없으면 재생이 아니라 재조회를 한다.
        if (contentsRef.current.length) {
          playCurrentRef.current();
        } else {
          void loadPlaylistRef.current("network_recovered");
        }

        void sendDeviceLog({
          deviceId,
          eventType: "NETWORK_RECOVERED",
          level: "warn",
          message: `network reconnected after ${Math.round(
            offlineMs / 1000,
          )}s offline`,
          payload: {
            offlineMs,
          },
        });
      });
    } catch (error) {
      console.log(
        "[PLAYER] netinfo subscribe failed. keep default network state:",
        getErrorMessage(error),
      );
    }

    return () => {
      try {
        unsubscribe?.();
      } catch (error) {
        console.log(
          "[PLAYER] netinfo unsubscribe failed:",
          getErrorMessage(error),
        );
      }
    };
  }, [deviceId]);

  useEffect(() => {
    handleNativeCommandRef.current = handleNativeCommand;
  }, [handleNativeCommand]);

  useEffect(() => {
    handleStatusRequestRef.current = handleStatusRequest;
  }, [handleStatusRequest]);

  useEffect(() => {
    checkAndApplyUpdateRef.current = checkAndApplyUpdate;
  }, [checkAndApplyUpdate]);

  /**
   * 시간 기반 업데이트 확인.
   *
   * 이게 없을 때는 `checkAndApplyUpdate` 를 부르는 곳이 Pusher 이벤트
   * 두 곳뿐이었다. 즉 **원격으로 고칠 수 있는 유일한 통로가, 고장난 통로
   * 그 자체에 의존**했다. Pusher 가 붙지 않는 기기는 수정본을 받을 방법이
   * 없어서 사람이 가는 것 말고는 답이 없었다.
   *
   * 확인은 두 번 건다.
   *
   *   부팅 후 2분  — 사람이 전원을 껐다 켠 직후. 죽어 있던 기기가 최신본을
   *                  받는 지점이다. 이 시점의 재시작은 어차피 부팅 중이라
   *                  화면이 끊길 것도 없다.
   *   새벽 3~5시   — 몇 달째 재부팅되지 않는 기기를 위한 안전망.
   *
   * `checkAndApplyUpdate` 는 이름 그대로 **확인만 하는 것이 아니라
   * 받아서 적용(재시작)까지 한다.** 그래서 낮에는 걸지 않는다.
   */
  useEffect(() => {
    if (!deviceId) return;

    const bootTimer = setTimeout(() => {
      void checkAndApplyUpdateRef.current("boot");
    }, UPDATE_BOOT_CHECK_DELAY);

    const timer = setInterval(() => {
      const hour = new Date().getHours();

      if (hour < UPDATE_QUIET_HOUR_START || hour >= UPDATE_QUIET_HOUR_END) {
        return;
      }

      void checkAndApplyUpdateRef.current("quiet_hours");
    }, UPDATE_PERIODIC_CHECK_INTERVAL);

    return () => {
      clearTimeout(bootTimer);
      clearInterval(timer);
    };
  }, [deviceId]);

  useEffect(() => {
    playCurrentRef.current = playCurrent;
  }, [playCurrent]);

  // 앱이 백그라운드에 있는 동안 Pusher 웹소켓이 끊기는데, 복귀해도 자동으로
  // 다시 붙지 않는 경우가 있다. 그러면 어드민에서 보내는 새로고침·명령이
  // 영영 도착하지 않는다. 연결이 끊겨 있으면 다시 붙이고 채널도 재구독한다.
  useEffect(() => {
    reconnectPusherRef.current = async (reason: string) => {
      const pusher = pusherRef.current;

      if (!pusher) {
        console.log("[PUSHER] reconnect skipped: no instance", reason);
        return;
      }

      // pusherConnected 로 걸러내지 않는다. SDK 가 백그라운드 전환 시
      // DISCONNECTED 를 알려주지 않으면 이 값이 계속 true 로 남아 있어서
      // 재연결이 영영 걸리지 않는다. connect() 는 이미 붙어 있어도 안전하다.
      console.log("[PUSHER] reconnect requested:", {
        reason,
        pusherConnected: statusSnapshotRef.current.pusherConnected,
        channelNames: pusherChannelNamesRef.current,
      });

      try {
        await pusher.connect();

        for (const channelName of pusherChannelNamesRef.current) {
          try {
            await pusher.subscribe({ channelName });
          } catch (error) {
            // 이미 구독돼 있으면 여기서 에러가 날 수 있다. 무시해도 된다.
            console.log("[PUSHER] resubscribe skipped:", {
              channelName,
              error: getErrorMessage(error),
            });
          }
        }

        console.log("[PUSHER] reconnect completed:", reason);

        // 5분마다 도는 정기 확인의 성공은 남기지 않는다.
        //
        // 워치독이 pusherConnected 게이트를 뗀 뒤로는 붙어 있어도 5분에
        // 한 번씩 connect() 를 부른다. 그때마다 이 로그를 남기면 **정상
        // 기기가 매일 이 eventType 의 하루 상한(40건)을 혼자 다 태운다.**
        // 남겨야 하는 건 "끊겼다가 다시 붙었다"는 사실이지 정기 점검이
        // 무사했다는 사실이 아니다.
        if (reason !== "watchdog_periodic") {
          void sendDeviceLog({
            deviceId,
            eventType: "PUSHER_RECONNECTED",
            level: "info",
            message: `pusher reconnected (${reason})`,
            payload: {
              reason,
              channelNames: pusherChannelNamesRef.current,
            },
          });
        }
      } catch (error) {
        const message = getErrorMessage(error);

        console.log("[PUSHER] reconnect failed:", message);

        void sendDeviceLog({
          deviceId,
          eventType: "PUSHER_CONNECTION_ERROR",
          level: "warn",
          message: `pusher reconnect failed (${reason}): ${message}`,
          payload: {
            reason,
            channelNames: pusherChannelNamesRef.current,
          },
        });
      }
    };
  }, [deviceId]);

  // 위 두 트리거(복귀/네트워크 복구)로도 못 붙는 경우를 대비한 워치독.
  // 무인 운영이라 사람이 알아채기 어려우므로 주기적으로 한 번씩 확인한다.
  useEffect(() => {
    let tick = 0;

    const timer = setInterval(() => {
      tick += 1;

      if (!networkStateRef.current.isConnected) return;

      const looksConnected = statusSnapshotRef.current.pusherConnected;

      // pusherConnected 만 보고 거르면 안 된다.
      //
      // reconnectPusher 쪽에는 "SDK 가 DISCONNECTED 를 안 알려주면 이 값이
      // true 로 굳어 재연결이 영영 안 걸린다"는 주석이 달려 있는데, 정작
      // 그걸 호출하는 이 워치독이 그 값으로 자기를 껐다. **막으려던 상황에서
      // 정확히 꺼지는** 구조였다. 학교 방화벽이 유휴 웹소켓을 조용히 끊으면
      // (FIN 없이) 상태 전이가 올라오지 않아 기기가 무기한 침묵한다.
      //
      // 끊긴 것으로 보이면 매분, 붙어 있는 것으로 보여도 5분에 한 번은
      // 붙여본다. connect() 는 이미 붙어 있어도 안전하다.
      if (looksConnected && tick % PUSHER_FORCE_RECONNECT_TICKS !== 0) return;

      void reconnectPusherRef.current(
        looksConnected ? "watchdog_periodic" : "watchdog",
      );
    }, PUSHER_RECONNECT_CHECK_INTERVAL);

    return () => {
      clearInterval(timer);
    };
  }, []);

  // 홈 버튼 등으로 앱이 백그라운드로 갔다 오면 영상이 멈춘 채로 남는다.
  // (백그라운드 진입 시 재생이 정지되는데, 복귀할 때 자동으로 다시 시작되지는
  //  않는다) 복귀하면 현재 콘텐츠를 다시 재생해서 확실히 복구한다.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      // 리스너가 실제로 도는지, 어떤 상태로 바뀌는지 확인용.
      // 셋탑박스가 앱을 런처로 쓰는 경우 홈 버튼을 눌러도 백그라운드로
      // 가지 않을 수 있어서, 이 로그가 안 찍히면 그 가능성부터 봐야 한다.
      console.log("[PLAYER] app state changed:", {
        nextState,
        playerStatus: statusSnapshotRef.current.status,
        pusherConnected: statusSnapshotRef.current.pusherConnected,
      });

      isAppActiveRef.current = nextState === "active";

      if (nextState !== "active") {
        // 무인 기기가 왜 백그라운드로 갔는지(오토런 이탈, 다른 앱 실행 등)
        // 추적할 수 있도록 남긴다.
        void sendDeviceLog({
          deviceId,
          eventType: "APP_BACKGROUNDED",
          level: "info",
          message: `app went to ${nextState}`,
          payload: {
            nextState,
            playerStatus: statusSnapshotRef.current.status,
          },
        });

        return;
      }

      // 백그라운드에 있던 동안은 재생 위치가 멈춰 있었다. 그 시간을 정지로
      // 세지 않도록 기준 시각을 지금으로 다시 잡는다.
      lastVideoProgressAtRef.current = lastVideoProgressAtRef.current
        ? Date.now()
        : 0;

      // 복귀했으면 Pusher 는 재생 상태와 무관하게 먼저 확인한다.
      void reconnectPusherRef.current("app_resumed");

      if (statusSnapshotRef.current.status !== "playing") return;

      const now = Date.now();

      if (
        now - lastResumeReplayAtRef.current <
        APP_RESUME_REPLAY_MIN_INTERVAL
      ) {
        console.log("[PLAYER] app resumed but replay skipped (too soon)");
        return;
      }

      lastResumeReplayAtRef.current = now;

      console.log("[PLAYER] app resumed. restart current content");

      void sendDeviceLog({
        deviceId,
        eventType: "APP_RESUMED",
        level: "info",
        message: "app returned to foreground. restarting current content",
        payload: {
          currentIndex: currentIndexRef.current,
          contentsLength: contentsRef.current.length,
        },
      });

      unlockTransition();
      playCurrentRef.current();
    });

    return () => {
      subscription.remove();
    };
  }, [deviceId, unlockTransition]);

  useEffect(() => {
    statusSnapshotRef.current = {
      status,
      errorMessage,
      pusherConnected,
    };
  }, [status, errorMessage, pusherConnected]);

  // 로그에 붙는 "그때 무엇을 하던 중이었나"(logContext.ts).
  useEffect(() => {
    setLogContext({ status, items: contentsRef.current.length });
  }, [status]);

  useEffect(() => {
    getCurrentStatusPayloadRef.current = (reason: string) => {
      const current = contentsRef.current[currentIndexRef.current];
      const snapshot = statusSnapshotRef.current;

      return {
        deviceId,
        online: true,
        currentUrl: current?.url || "",
        app: getAppStatusPayload(),
        player: {
          mode: "native",
          platform: "android",
          status: snapshot.status,
          reason,

          currentIndex: currentIndexRef.current,
          currentDisplayIndex: contentsRef.current.length
            ? currentIndexRef.current + 1
            : null,
          contentsLength: contentsRef.current.length,
          currentContentUrl: current?.url || "",
          currentContentType: current?.type || "",

          pusherConnected: snapshot.pusherConnected,
          ...getCurrentDeviceOrientation(),
          lastError: snapshot.errorMessage || null,
          checkedAtClient: Date.now(),
        },
        network: {
          isConnected: networkStateRef.current.isConnected,
          lastOfflineMs: networkStateRef.current.lastOfflineMs || null,
          lastOfflineAt: networkStateRef.current.lastOfflineAt || null,
          // 지금 실제로 쓰고 있는 API 주소.
          //
          // 1순위 프록시(info-on.cloud)가 죽으면 앱이 조용히 Rails 직결로
          // 넘어간다. 조용한 게 기기 입장에서는 맞지만, 우리는 알아야 한다.
          // 여러 기기가 동시에 폴백으로 돌고 있으면 프록시가 죽은 것이다.
          apiBase: getActiveApiBase(),
          checkedAtClient: Date.now(),
        },
      };
    };
  }, [deviceId]);

  /**
   * 기기 시간대가 KST 인지 한 번 확인한다.
   *
   * 편성 판정은 `formatLocalDate(now)` 와 `now.getHours()` 만 쓴다. 즉
   * **기기 로컬 시간대가 곧 판정 기준**인데, 편성 문자열은 KST 고정이다.
   * 둘이 다르면 그 차이만큼 통째로 어긋난다. 예를 들어 UTC 로 잡힌 기기는
   * 09:00~17:00 편성을 한 번도 틀지 않고, 대신 선생님이 꺼둔 캠토를 종일
   * 튼다. 화면은 멀쩡해 보이므로 아무도 모른다.
   *
   * 판정이 *안정적으로* 틀리면 SCHEDULE_SHADOW_DIFF 도 거의 안 나가므로
   * 따로 한 번 알린다. 고치는 건 기기 설정이라 코드로 할 수 있는 건
   * "보이게 만드는 것"까지다.
   */
  useEffect(() => {
    if (!deviceId) return;

    const offsetMinutes = -new Date().getTimezoneOffset();

    if (offsetMinutes === KST_OFFSET_MINUTES) return;

    console.log("[SCHEDULE] device timezone is not KST:", offsetMinutes);

    void sendDeviceLog({
      deviceId,
      eventType: "DEVICE_TIMEZONE_MISMATCH",
      level: "warn",
      message: `device timezone is UTC${offsetMinutes >= 0 ? "+" : ""}${
        offsetMinutes / 60
      }, expected KST (+9)`,
      payload: {
        offsetMinutes,
        expected: KST_OFFSET_MINUTES,
        deviceLocalTime: formatLocalDateTime(new Date()),
      },
    });
  }, [deviceId]);

  /**
   * 살아 있다는 신호.
   *
   * 이게 없을 때는 어드민의 기기 상태가 **명령을 보냈을 때만** 갱신됐다.
   * 그래서 조용한 기기가 정상인지 죽은 건지 구별할 수단이 아예 없었다.
   * Quber 네이티브 호출은 하지 않는다(최대 18초가 걸리고, 여기서 알고 싶은
   * 것은 "앱이 돌고 있는가" 하나뿐이다).
   */
  useEffect(() => {
    if (!deviceId) return;

    const beat = () => {
      void updateDeviceStatus(getCurrentStatusPayloadRef.current("heartbeat"));
    };

    beat();

    const timer = setInterval(beat, HEARTBEAT_INTERVAL);

    return () => {
      clearInterval(timer);
    };
  }, [deviceId]);

  /**
   * 측정한 화면 방향을 서버에 한 번 올린다.
   *
   * 등록할 때는 `"default"` 를 보낸다 — 설치 시점에는 박스가 어느 방향으로
   * 걸릴지 앱이 모른다. 그 값이 DB 에 그대로 남아서 서버는 어느 게시판이
   * 세로인지 모른다. 그래서 기본 플레이리스트(가로/세로)를 사람이 기억해서
   * 배정하고 있다.
   *
   * 앱은 화면 크기로 안다. 부팅 때 한 번 알려준다.
   *
   * - **정사각이나 측정 실패는 올리지 않는다.** 모르는 것을 단정하면,
   *   틀린 방향이 확신에 차서 어드민에 적힌다. 비워두는 편이 낫다
   * - 마지막으로 올린 값을 디스크에 남겨 같은 값을 매번 보내지 않는다
   * - 실패해도 재생에는 영향이 없다. 다음 부팅 때 다시 시도한다
   */
  useEffect(() => {
    if (!deviceId || !token) return;

    let cancelled = false;

    const report = async () => {
      const { orientation } = getCurrentDeviceOrientation();

      if (orientation !== "landscape" && orientation !== "portrait") return;
      if ((await getSavedOrientation()) === orientation || cancelled) return;

      try {
        await reportDeviceOrientation(token, deviceId, orientation);
        if (cancelled) return;
        await saveOrientation(orientation);
        console.log(`[DEVICE] orientation reported: ${orientation}`);
      } catch (error) {
        console.log("[DEVICE] report orientation failed:", error);
      }
    };

    /**
     * 부팅 직후를 피한다. 로그인·플레이리스트 조회와 겹치는 데다,
     * 그 시점의 `Dimensions.get("window")` 는 아직 최종 크기가 아닐 수 있다.
     */
    const timer = setTimeout(() => void report(), 30 * 1000);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [deviceId, token]);

  useEffect(() => {
    void loadPlaylist("mount");

    return () => {
      playSeqRef.current += 1;
      clearTimers();
      unlockTransition();
      clearVideo();
    };
  }, [clearTimers, clearVideo, loadPlaylist]);

  useEffect(() => {
    if (status !== "playing") return;
    playCurrent();
    // replayTick 은 "인덱스는 그대로인데 다시 재생해야 하는" 경우에만 올라간다.
    // (콘텐츠 1개짜리 플레이리스트 반복 재생)
  }, [currentIndex, replayTick, playCurrent, status]);

  // 네트워크가 끊겼고 화면에 아무것도 표시되지 않는 상태가 이어지면
  // 검은 화면 대신 안내를 띄운다. (이미지가 떠 있으면 그대로 두는 게 낫다)
  useEffect(() => {
    // 화면에 보이는 이미지: back 레이어가 있고 로드에 실패하지 않았거나,
    // front 레이어가 올라와 있는 경우.
    const hasVisibleImage =
      (!!backImageUrl && !backImageFailed) || !!frontImageUrl;
    const isBlank = !videoVisible && !hasVisibleImage;

    if (!isOffline || !isBlank) {
      setShowOfflineNotice(false);
      return;
    }

    const timer = setTimeout(() => {
      setShowOfflineNotice(true);
    }, BLANK_SCREEN_NOTICE_DELAY);

    return () => {
      clearTimeout(timer);
    };
  }, [isOffline, videoVisible, backImageUrl, frontImageUrl, backImageFailed]);

  /**
   * 조회 오류에서 빠져나오는 유일한 길.
   *
   * 예전에는 setTimeout 하나였다. 재시도가 또 실패하면 loadPlaylist 가
   * setStatus("error") 를 부르는데 **이미 "error" 라 값이 바뀌지 않는다.**
   * 그러면 리렌더가 없고, deps 가 [status, loadPlaylist] 뿐이라 이펙트도 다시
   * 돌지 않아 **타이머가 재무장되지 않았다.** 즉 자동 재조회가 기기 수명 동안
   * 딱 한 번만 동작했다. 화면에는 "30초 후 자동으로 다시 조회합니다"라고
   * 계속 떠 있는데 실제로는 다시 조회하지 않는 상태다.
   *
   * 학교 셋탑이 공유기보다 먼저 부팅되거나 서버가 잠깐 흔들리면 그 길로
   * 오류 화면에 영구히 갇혔다. 무인 40대에서 사람이 가야만 풀린다.
   *
   * 간격은 점점 늘린다. 서버 장애가 길어질 때 40대가 30초마다 두드리면
   * 하루 11만 건이 된다. 다시 붙으면 status 가 바뀌어 이 이펙트가 정리된다.
   */
  useEffect(() => {
    if (status !== "error") return;

    let cancelled = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const schedule = () => {
      if (cancelled) return;

      const delay = Math.min(
        ERROR_RETRY_DELAY * 2 ** attempt,
        ERROR_RETRY_MAX_DELAY,
      );

      timer = setTimeout(() => {
        if (cancelled) return;

        attempt += 1;

        // await 하지 않는다. 서버가 헤더만 보내고 멈추는 경우처럼 요청 하나가
        // 영영 끝나지 않으면, 기다리는 순간 재시도 사슬 자체가 끊긴다.
        void loadPlaylist("error_auto_retry");

        schedule();
      }, delay);
    };

    schedule();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [status, loadPlaylist]);

  // "재생할 콘텐츠가 없습니다"도 빠져나올 길이 있어야 한다. 원래는 자동 재조회가
  // 없어서, 한 번 이 상태가 되면 관리자가 새로고침을 눌러줄 때까지 그대로였다.
  // 플레이리스트를 새로 연결한 경우에도 이 주기 안에 자동으로 반영된다.
  useEffect(() => {
    if (status !== "empty") return;

    const timer = setInterval(() => {
      void loadPlaylist("empty_auto_retry");
    }, EMPTY_RETRY_DELAY);

    return () => {
      clearInterval(timer);
    };
  }, [status, loadPlaylist]);

  // 재생 중에도 목록을 주기적으로 다시 확인한다. PLAYLIST_POLL_INTERVAL 참고.
  //
  // loadPlaylistRef 를 쓰는 이유: loadPlaylist 를 의존성에 넣으면 그 useCallback
  // 이 다시 만들어질 때마다 타이머가 초기화돼, 주기가 영영 안 차는 기기가 생긴다.
  useEffect(() => {
    if (status !== "playing") return;

    const timer = setInterval(() => {
      // 홈 화면에 나가 있는 동안은 조회하지 않는다. 돌아올 때 어차피
      // APP_RESUMED 경로가 재생을 다시 건다.
      if (!isAppActiveRef.current) return;

      void loadPlaylistRef.current("periodic_refresh");
    }, PLAYLIST_POLL_INTERVAL);

    return () => {
      clearInterval(timer);
    };
  }, [status]);

  useEffect(() => {
    if (!deviceId) return;

    setupAutoRun().then((autoRunResult) => {
      void sendDeviceLog({
        deviceId,
        eventType: "QUBER_AUTORUN_SETUP",
        level: "info",
        message: "Quber AutoRun setup completed",
        payload: autoRunResult,
      });
    });
  }, [deviceId]);

  useEffect(() => {
    if (!deviceId) {
      console.log("[PUSHER] setup skipped: missing deviceId");
      return;
    }

    if (!PUSHER_KEY || !PUSHER_CLUSTER) {
      console.log("[PUSHER] setup skipped: missing config", {
        hasKey: !!PUSHER_KEY,
        cluster: PUSHER_CLUSTER,
      });

      void sendDeviceLog({
        deviceId,
        eventType: "PUSHER_SETUP_ERROR",
        level: "warn",
        message: "missing pusher config",
        payload: {
          hasKey: !!PUSHER_KEY,
          cluster: PUSHER_CLUSTER,
        },
      });

      return;
    }

    const normalizedDeviceId = String(deviceId);
    const setupKey = `${normalizedDeviceId}:${PUSHER_KEY}:${PUSHER_CLUSTER}`;

    if (isPusherSetupRef.current && pusherSetupKeyRef.current === setupKey) {
      console.log("[PUSHER] duplicate setup prevented:", {
        setupKey,
        channelNames: pusherChannelNamesRef.current,
      });

      return;
    }

    let isMounted = true;

    const controlChannelName = `${CONTROL_CHANNEL_PREFIX}-${normalizedDeviceId}`;
    const nativeChannelName = `${NATIVE_CHANNEL_PREFIX}-${normalizedDeviceId}`;
    const channelNames = [controlChannelName, nativeChannelName];

    isPusherSetupRef.current = true;
    pusherSetupKeyRef.current = setupKey;
    pusherChannelNamesRef.current = channelNames;

    // 최근에 처리한 명령. key -> 처리 시각(ms)
    const handledEvents = new Map<string, number>();

    const isDuplicateEvent = (event: PusherEvent, data: unknown) => {
      const requestedAt =
        data && typeof data === "object"
          ? (data as { requestedAt?: unknown }).requestedAt
          : undefined;

      // requestedAt 이 없는 명령은 거를 근거가 없다. 그대로 처리한다.
      if (typeof requestedAt !== "number") return false;

      const key = `${event.channelName}:${event.eventName}:${requestedAt}`;
      const now = Date.now();

      for (const [oldKey, at] of handledEvents) {
        if (now - at > PUSHER_DEDUPE_TTL) handledEvents.delete(oldKey);
      }

      if (handledEvents.has(key)) {
        console.log("[PUSHER] duplicate event ignored:", {
          channelName: event.channelName,
          eventName: event.eventName,
          requestedAt,
        });

        return true;
      }

      handledEvents.set(key, now);

      // 오래된 것부터 버린다(Map 은 삽입 순서를 지킨다).
      while (handledEvents.size > PUSHER_DEDUPE_MAX_KEYS) {
        const oldest = handledEvents.keys().next().value;
        if (oldest === undefined) break;
        handledEvents.delete(oldest);
      }

      return false;
    };

    const routePusherEvent = (event: PusherEvent) => {
      console.log("[PUSHER] event:", {
        channelName: event.channelName,
        eventName: event.eventName,
        data: event.data,
        expectedChannels: channelNames,
      });

      if (!isMounted) return;

      if (!channelNames.includes(event.channelName)) {
        console.log("[PUSHER] ignored event from other channel:", {
          channelName: event.channelName,
          eventName: event.eventName,
        });

        return;
      }

      const eventData = parsePusherData(event.data);

      if (isDuplicateEvent(event, eventData)) return;

      if (event.channelName === controlChannelName) {
        if (event.eventName === PUSHER_STATUS_REQUEST_EVENT) {
          void handleStatusRequestRef.current(eventData);
          return;
        }

        if (event.eventName === PUSHER_CHECK_UPDATE_EVENT) {
          void checkAndApplyUpdateRef.current("pusher_check_update", eventData);
          return;
        }

        if (event.eventName === PUSHER_REFRESH_EVENT) {
          console.log("[PUSHER] refresh received:", event.channelName);

          void sendDeviceLog({
            deviceId: normalizedDeviceId,
            eventType: "PUSHER_REFRESH_RECEIVED",
            level: "info",
            message: "refresh received from admin",
            payload: {
              eventData,
            },
          });

          void loadPlaylistRef.current("pusher_refresh");

          // 어드민은 편성을 저장하면 refresh 를 보낸다. 편성을 서버에서
          // 10분마다 읽으므로(A4) 여기서 바로 다시 읽어야 저장 직후 반영된다.
          refreshTimeScheduleNow("pusher_refresh");
          return;
        }

        console.log("[PUSHER] unknown control event:", {
          eventName: event.eventName,
          eventData,
        });

        return;
      }

      void handleNativeCommandRef.current(
        event.eventName,
        eventData,
        event.channelName,
      );
    };

    async function setupPusher() {
      try {
        console.log("[PUSHER] setup start:", {
          setupKey,
          deviceId: normalizedDeviceId,
          controlChannelName,
          nativeChannelName,
          channelNames,
          hasKey: !!PUSHER_KEY,
          cluster: PUSHER_CLUSTER,
        });

        const pusher = Pusher.getInstance();

        pusherRef.current = pusher;

        await pusher.init({
          apiKey: PUSHER_KEY,
          cluster: PUSHER_CLUSTER,

          onConnectionStateChange: (currentState, previousState) => {
            console.log("[PUSHER] state:", {
              previousState,
              currentState,
              channelNames,
            });

            if (!isMounted) return;

            setPusherConnected(currentState === "CONNECTED");
          },

          onError: (message, code, error) => {
            console.log("[PUSHER] error:", {
              message,
              code,
              error,
              channelNames,
            });

            if (!isMounted) return;

            setPusherConnected(false);

            void sendDeviceLog({
              deviceId: normalizedDeviceId,
              eventType: "PUSHER_CONNECTION_ERROR",
              level: "warn",
              message: String(message || "pusher connection error"),
              payload: {
                code,
                error,
                channelNames,
              },
            });
          },

          onEvent: (event: PusherEvent) => {
            routePusherEvent(event);
          },
        });

        console.log("[PUSHER] connect requested");

        await pusher.connect();

        console.log("[PUSHER] connect completed. subscribing:", channelNames);

        for (const channelName of channelNames) {
          await pusher.subscribe({
            channelName,

            onSubscriptionSucceeded: (...args: unknown[]) => {
              console.log("[PUSHER] subscription succeeded:", {
                channelName,
                args,
              });
            },

            onSubscriptionError: (...args: unknown[]) => {
              console.log("[PUSHER] subscription error:", {
                channelName,
                args,
              });

              void sendDeviceLog({
                deviceId: normalizedDeviceId,
                eventType: "PUSHER_CONNECTION_ERROR",
                level: "warn",
                message: "pusher subscription error",
                payload: {
                  channelName,
                  args,
                },
              });
            },
          });
        }

        console.log("[PUSHER] setup completed:", channelNames);

        pusherSetupFailCountRef.current = 0;
      } catch (error) {
        const message = getErrorMessage(error);

        console.log("[PUSHER] setup failed:", message);

        if (!isMounted) return;

        setPusherConnected(false);

        isPusherSetupRef.current = false;
        pusherSetupKeyRef.current = null;
        pusherRef.current = null;

        // 다시 돌 트리거를 직접 만든다. 이게 없으면 여기서 끝이다.
        const retryDelay = Math.min(
          PUSHER_SETUP_RETRY_DELAY * 2 ** pusherSetupFailCountRef.current,
          PUSHER_SETUP_RETRY_MAX_DELAY,
        );

        pusherSetupFailCountRef.current += 1;

        if (pusherSetupRetryTimerRef.current) {
          clearTimeout(pusherSetupRetryTimerRef.current);
        }

        pusherSetupRetryTimerRef.current = setTimeout(() => {
          pusherSetupRetryTimerRef.current = null;
          setPusherSetupAttempt((n) => n + 1);
        }, retryDelay);

        void sendDeviceLog({
          deviceId: normalizedDeviceId,
          eventType: "PUSHER_SETUP_ERROR",
          level: "warn",
          message,
          payload: {
            channelNames,
            retryDelay,
            failCount: pusherSetupFailCountRef.current,
          },
        });
      }
    }

    void setupPusher();

    return () => {
      isMounted = false;

      console.log("[PUSHER] cleanup:", {
        setupKey,
        channelNames,
      });

      setPusherConnected(false);

      const pusher = pusherRef.current;

      if (pusher) {
        for (const channelName of pusherChannelNamesRef.current) {
          try {
            void pusher.unsubscribe({
              channelName,
            });
          } catch (error) {
            console.log("[PUSHER] unsubscribe failed:", {
              channelName,
              error,
            });
          }
        }

        try {
          void pusher.disconnect();
        } catch (error) {
          console.log("[PUSHER] disconnect failed:", error);
        }
      }

      pusherRef.current = null;
      pusherChannelNamesRef.current = [];
      isPusherSetupRef.current = false;
      pusherSetupKeyRef.current = null;

      if (pusherSetupRetryTimerRef.current) {
        clearTimeout(pusherSetupRetryTimerRef.current);
        pusherSetupRetryTimerRef.current = null;
      }
    };
    // pusherSetupAttempt 가 이 이펙트를 다시 도는 유일한 길이다.
  }, [deviceId, pusherSetupAttempt]);

  useEventListener(player, "playingChange", ({ isPlaying }) => {
    if (!isPlaying) return;

    const seq = preparingVideoSeqRef.current || activeVideoSeqRef.current;

    if (!seq || playSeqRef.current !== seq) {
      console.log("[PLAYER] ignored stale playingChange");
      return;
    }

    if (activeContentTypeRef.current !== "video") {
      console.log(
        "[PLAYER] ignored playingChange while active content is not video",
      );
      return;
    }

    if (videoStartTimerRef.current) {
      clearTimeout(videoStartTimerRef.current);
      videoStartTimerRef.current = null;
    }

    console.log("[PLAYER] video playing");

    // 영상이 실제로 재생되기 시작했으면 그동안 쌓인 실패 기록을 지운다.
    // (연속 실패만 자동 재시작 대상으로 보기 위함)
    videoFailureTimesRef.current = [];
    sameIndexRetryRef.current = 0;

    isPreparingVideoRef.current = false;
    activeVideoSeqRef.current = seq;
    preparingVideoSeqRef.current = 0;

    // 정지 감시 시작점. 실제로 재생이 시작된 이 시점부터 센다.
    // (여기서 걸지 않으면 준비에 오래 걸린 영상이 시작하자마자 정지로 잡힌다)
    lastVideoProgressAtRef.current = Date.now();

    setVideoVisibleSafely(true);
    setImageUrlSafely("");
    unlockTransition();
  });

  /**
   * 재생 위치가 전진하는지만 본다.
   *
   * `player.timeUpdateEventInterval = 1` 은 이미 켜져 있었는데 **듣는 쪽이
   * 없었다.** 1초마다 오는 이 이벤트가 영상 구간의 유일한 생존 신호다.
   *
   * 뒤로 간 경우(네이티브 loop 가 0 으로 되감음)도 전진으로 친다. 그러지
   * 않으면 영상 1개짜리 반복 재생이 매 바퀴마다 정지로 오인된다.
   */
  useEventListener(player, "timeUpdate", ({ currentTime }) => {
    if (activeContentTypeRef.current !== "video") return;

    const position = Number(currentTime);

    if (!Number.isFinite(position)) return;

    if (Math.abs(position - lastVideoPositionRef.current) < 0.05) return;

    lastVideoPositionRef.current = position;
    lastVideoProgressAtRef.current = Date.now();
  });

  useEventListener(player, "playToEnd", () => {
    if (activeContentTypeRef.current !== "video") {
      console.log("[PLAYER] ignored stale video ended event");
      return;
    }

    if (!videoVisibleRef.current) {
      console.log("[PLAYER] ignored video ended while video is not visible");
      return;
    }

    const seq = activeVideoSeqRef.current;

    if (!seq || playSeqRef.current !== seq) {
      console.log("[PLAYER] ignored stale video ended seq");
      return;
    }

    // 콘텐츠가 1개뿐이면 네이티브 loop 가 알아서 반복한다. 여기서 전환을 걸면
    // 플레이어를 다시 세팅하느라 매 회차마다 화면이 깜빡인다.
    if (contentsRef.current.length <= 1) {
      /**
       * **안드로이드에서는 네이티브 loop 가 정상이어도 이 이벤트가 온다.**
       *
       * 원래 주석은 "loop 가 켜져 있으면 애초에 이 이벤트가 오지 않는다"
       * 였는데 expo-video 안드로이드 구현이 그렇지 않다.
       *
       *   VideoPlayer.kt
       *     override fun onMediaItemTransition(mediaItem, reason) {
       *       if (reason == MEDIA_ITEM_TRANSITION_REASON_REPEAT) {
       *         sendEvent(PlayerEvent.PlayedToEnd())
       *
       * 그래서 영상 1개짜리 플레이리스트는 **한 바퀴 돌 때마다** 아래로
       * 들어왔다. 매 회차 currentTime = 0 을 다시 걸어 되감기가 두 번
       * 일어나고, "native loop did not repeat" 경고가 40분이면 그 이벤트의
       * 하루 상한(40건)을 태우고, 2초 확인 타이머가 매번 재무장되면서
       * 그 시점에 버퍼링 중이면 재생 목록을 통째로 다시 불렀다.
       *
       * 지금 실제로 재생 중이면 loop 가 제 일을 한 것이다. 아무것도 하지
       * 않는다.
       */
      let isActuallyPlaying = false;

      try {
        isActuallyPlaying = player.playing === true;
      } catch (error) {
        console.log(
          "[PLAYER] read player.playing failed:",
          getErrorMessage(error),
        );
      }

      if (isActuallyPlaying) {
        console.log("[PLAYER] single video looped by native player");
        return;
      }

      console.log("[PLAYER] single video content. replay in place");

      // 여기까지 왔으면 네이티브 loop 가 실제로 멈춘 것이다.
      // 어느 기기가 그런지 알아야 하므로 어드민에도 남긴다(60초 스로틀 적용됨).
      void sendDeviceLog({
        deviceId,
        eventType: "SINGLE_VIDEO_REPLAY",
        level: "warn",
        message: "native loop did not repeat. replaying single video in place",
        url: contentsRef.current[0]?.url || "",
        payload: {
          contentsLength: contentsRef.current.length,
        },
      });

      // 플레이어를 새로 세팅하지 않고 되감아서 다시 재생한다
      // (플레이어를 다시 만들면 화면이 깜빡인다).
      try {
        player.loop = true;
        player.currentTime = 0;
        player.play();
      } catch (error) {
        console.log(
          "[PLAYER] single video replay failed:",
          getErrorMessage(error),
        );
      }

      // 위 방법도 안 먹는 기기가 있으면 검은 화면으로 멈춘다. 잠시 뒤 실제로
      // 재생 중인지 확인하고, 아니면 현재 콘텐츠를 처음부터 다시 로드한다.
      if (singleVideoReplayTimerRef.current) {
        clearTimeout(singleVideoReplayTimerRef.current);
      }

      singleVideoReplayTimerRef.current = setTimeout(() => {
        singleVideoReplayTimerRef.current = null;

        if (playSeqRef.current !== seq) return;
        if (contentsRef.current.length > 1) return;

        let isPlaying = false;

        try {
          isPlaying = !!player.playing;
        } catch {
          isPlaying = false;
        }

        if (isPlaying) return;

        console.log(
          "[PLAYER] single video replay did not start. reload current",
        );

        void sendDeviceLog({
          deviceId,
          eventType: "SINGLE_VIDEO_RELOAD",
          level: "warn",
          message:
            "single video replay did not start. reloading current content",
          url: contentsRef.current[0]?.url || "",
          payload: {
            contentsLength: contentsRef.current.length,
          },
        });

        unlockTransition();
        playCurrentRef.current();
      }, SINGLE_VIDEO_REPLAY_CHECK_DELAY);

      return;
    }

    console.log("[PLAYER] video ended");

    // 다음 이미지가 준비되기 전까지 VideoView를 유지한다.
    // 여기서 먼저 숨기면 영상 → 이미지 전환 사이에 검정 깜빡임이 생긴다.
    goNext("video_ended");
  });

  useEventListener(player, "statusChange", ({ status, error }) => {
    if (status !== "error") return;

    if (
      activeContentTypeRef.current !== "video" &&
      !isPreparingVideoRef.current &&
      !videoVisibleRef.current
    ) {
      console.log("[PLAYER] ignored stale video status error");
      return;
    }

    const seq = preparingVideoSeqRef.current || activeVideoSeqRef.current;

    if (seq && playSeqRef.current !== seq) {
      console.log("[PLAYER] ignored stale video status error seq");
      return;
    }

    const message = getErrorMessage(error);

    console.log("[PLAYER] video status error:", message);

    isPreparingVideoRef.current = false;
    preparingVideoSeqRef.current = 0;
    setVideoVisibleSafely(false);

    void sendDeviceLog({
      deviceId,
      eventType: "VIDEO_STATUS_ERROR",
      level: "error",
      message,
      payload: {
        currentIndex: currentIndexRef.current,
        contentsLength: contentsRef.current.length,
        currentContentUrl:
          contentsRef.current[currentIndexRef.current]?.url || "",
        currentContentType:
          contentsRef.current[currentIndexRef.current]?.type || "",
      },
    });

    registerVideoFailureRef.current(
      "VIDEO_STATUS_ERROR",
      contentsRef.current[currentIndexRef.current]?.url || "",
      message,
    );

    unlockTransition();
    goNextImage("video_status_error");
  });

  useEffect(() => {
    if (status !== "playing") return;

    const timer = setInterval(() => {
      if (isTransitioningRef.current) return;
      if (!contentsRef.current.length) return;

      // ── 영상: 재생 위치가 전진하는지로 본다 ──────────────
      //
      // 콘텐츠가 1개뿐이어도 건너뛰지 않는다. 영상 1개짜리 기기가 바로
      // 아무 감시도 못 받던 경우였다.
      if (activeContentTypeRef.current === "video") {
        // 앱이 앞에 없으면 재생이 멈춰 있는 게 정상이다. 감시하지 않는다.
        if (!isAppActiveRef.current) return;
        if (!videoVisibleRef.current) return;
        if (!lastVideoProgressAtRef.current) return;

        const stalledMs = Date.now() - lastVideoProgressAtRef.current;

        if (stalledMs <= VIDEO_STALL_TIMEOUT) return;

        const stalledUrl =
          contentsRef.current[currentIndexRef.current]?.url || "";

        console.log("[PLAYER] video stall watchdog triggered:", {
          stalledMs,
          position: lastVideoPositionRef.current,
          url: stalledUrl,
        });

        void sendDeviceLog({
          deviceId,
          eventType: "VIDEO_STALLED",
          level: "warn",
          message: "video position stopped advancing. moving to next content",
          url: stalledUrl,
          payload: {
            stalledMs,
            position: lastVideoPositionRef.current,
            currentIndex: currentIndexRef.current,
            contentsLength: contentsRef.current.length,
          },
        });

        // 같은 정지로 10초마다 다시 찍히지 않게 기준 시각을 당겨둔다.
        lastVideoProgressAtRef.current = Date.now();

        goNextImage("video_stall_watchdog");
        return;
      }

      if (activeContentTypeRef.current !== "image") return;
      // 콘텐츠가 1장뿐이면 같은 이미지가 오래 떠 있는 게 정상이다.
      if (contentsRef.current.length <= 1) return;

      const elapsed = Date.now() - lastDisplayChangedAtRef.current;
      const allowedMs = Math.max(
        currentImageDurationMsRef.current + 15000,
        IMAGE_STUCK_TIMEOUT,
      );

      if (elapsed <= allowedMs) return;

      console.log("[PLAYER] image stuck watchdog triggered:", {
        elapsed,
        allowedMs,
        currentIndex: currentIndexRef.current,
        currentImageUrl: currentImageUrlRef.current,
      });

      void sendDeviceLog({
        deviceId,
        eventType: "IMAGE_STUCK_WATCHDOG",
        level: "warn",
        message: "same image displayed too long. moving to next content",
        url: currentImageUrlRef.current,
        payload: {
          elapsed,
          allowedMs,
          currentIndex: currentIndexRef.current,
          contentsLength: contentsRef.current.length,
        },
      });

      goNext("image_stuck_watchdog");
    }, DISPLAY_WATCHDOG_INTERVAL);

    return () => {
      clearInterval(timer);
    };
  }, [deviceId, goNext, goNextImage, status]);

  /**
   * ── 편성 구독 ────────────────────────────────────────────────
   *
   * 편성표를 서버에서 읽어(A4: 부팅·10분마다·Pusher refresh) ref 에 담아둔다. 여기서 무슨 일이 나도
   * 화면에는 영향이 없어야 한다 — 구독 실패는 scheduleStore 안에서 재구독
   * 백오프로 처리되고, 편성표가 영영 안 오면 "편성 없음"이 되어 지금까지와
   * 같은 동작이 된다.
   */
  useEffect(() => {
    if (!deviceId) return;

    return subscribeTimeSchedule(String(deviceId), (snapshot) => {
      // state 로 두지 않는다. 편성표는 판정에만 쓰이고 화면에 그리지 않으므로,
      // state 로 만들면 셋탑박스에 **아무 의미 없는 리렌더만** 유발한다.
      // 이렇게 하면 섀도 모드가 렌더를 단 한 번도 일으키지 않는다.
      scheduleEntriesRef.current = snapshot.entries;
    });
  }, [deviceId]);

  /**
   * ── 편성 재평가 ──────────────────────────────────────────────
   *
   * 30초마다 "지금 이 시각이면 무엇을 틀어야 하는가"를 다시 계산한다.
   * 결과가 직전과 다를 때만 로그를 남기고(로그 상한), SCHEDULE_ENABLED 가
   * 켜져 있으면 재생에도 반영한다.
   *
   * **경계 시각에 타이머를 거는 대신 30초 폴링을 쓰는 이유**: 경계 타이머는
   * 기기가 절전에 들어갔다 깨거나 시각이 보정되면 어긋나고, 그때 어긋난 걸
   * 알아챌 방법이 없다. 30초 폴링은 상태를 계속 되묻는 방식이라 어떤 이유로
   * 어긋나도 다음 30초에 스스로 맞춰진다. 계산은 전부 메모리 안에서 끝나고
   * 네트워크를 타지 않는다.
   */
  useEffect(() => {
    if (!deviceId) return;

    const evaluate = () => {
      try {
        // 기기 API 가 같은 플레이리스트를 중복으로 돌려주는 경우가 있어도
        // wouldChange 가 영구 true 가 되지 않도록 중복을 제거한다.
        const assigned = Array.from(
          new Set(assignedPlaylistIdsRef.current.map(Number)),
        );

        const entries = scheduleEntriesRef.current;

        // 아직 기기 정보를 못 받았으면 비교할 기준이 없다.
        // ★ 여기서 evaluate 를 끝내면 안 된다. 아래 반영 블록은 자기 조건을
        //    따로 확인하므로, 로그를 못 남기는 것과 반영을 못 하는 것을
        //    같은 return 으로 묶으면 안 된다.
        if (assigned.length) {
          const now = new Date();
          const resolution = resolveActivePlaylistIds(entries, assigned, now);

          const scheduled = [...resolution.playlistIds].sort((a, b) => a - b);
          const assignedSorted = [...assigned].sort((a, b) => a - b);

          // 지금 재생 중인 목록 = 배정된 전부(편성 적용 전 동작).
          // 편성을 켜면 이게 scheduled 로 바뀐다.
          const wouldChange = scheduled.join(",") !== assignedSorted.join(",");

          const signature = `${resolution.reason}:${scheduled.join(",")}`;

          // 결과가 그대로면 보내지 않는다. 로그 일일 상한을 아끼기 위함.
          // ★ return 이 아니라 조건문이어야 한다. return 으로 두면 "판정 결과가
          //    직전과 같은" tick 에서 아래 반영 블록이 통째로 건너뛰어져, 반영이
          //    "판정이 바뀌는 순간" 단 한 번만 일어난다. 그 한 번이 어떤 이유로든
          //    실패하면 다음 경계까지 몇 시간을 잘못된 목록으로 재생한다.
          if (signature !== shadowSignatureRef.current) {
            shadowSignatureRef.current = signature;

            const payload = {
              reason: resolution.reason,
              scheduledPlaylistIds: scheduled,
              assignedPlaylistIds: assignedSorted,
              unscheduledPlaylistIds: resolution.unscheduledPlaylistIds,
              scheduleEntryCount: entries.length,
              wouldChange,
              // 판정은 전부 기기 로컬 시각 기준이다. 나중에 서버 시각과 나란히 놓고
              // 시계가 틀어진 기기를 찾을 수 있도록 같이 남긴다.
              deviceLocalTime: formatLocalDateTime(now),
              // 시각뿐 아니라 **시간대**도 같이 남긴다. KST(540)가 아니면
              // 편성 판정 전체가 그 차이만큼 어긋난다.
              utcOffsetMinutes: -now.getTimezoneOffset(),
            };

            void sendDeviceLog({
              deviceId,
              eventType: wouldChange
                ? "SCHEDULE_SHADOW_DIFF"
                : "SCHEDULE_SHADOW",
              level: wouldChange ? "warn" : "info",
              message: SCHEDULE_ENABLED
                ? wouldChange
                  ? "편성에 따라 재생 목록을 바꿉니다"
                  : "편성 판정 결과가 현재 재생 목록과 같습니다"
                : wouldChange
                  ? "편성을 켜면 재생 목록이 달라집니다"
                  : "편성 판정 결과가 현재 재생 목록과 같습니다",
              payload,
            });

            console.log("[SCHEDULE]", payload);
          }
        }
      } catch (error) {
        // 판정이 재생을 방해하는 일은 절대 없어야 한다.
        console.log("[SCHEDULE] evaluate failed:", error);
      }

      // ── 여기서부터가 실제 반영 ──────────────────────────────
      // 위 로그 블록과 try 를 나눠 둔다. 로그 전송이 실패해도 반영은 돌아야
      // 하고, 반대로 반영에서 문제가 나도 로그는 남아야 진단이 된다.
      if (!SCHEDULE_ENABLED) return;

      try {
        const buckets = playlistBucketsRef.current;

        // 아직 한 번도 조회에 성공하지 못했으면 거를 원본이 없다.
        if (!buckets.length) return;

        const nextContents = selectContentsForNow(buckets, new Date());

        // null = 지금 나오는 걸 그대로 두라.
        //
        // 빈 배열도 같이 묶는다. 편성이 지목한 플레이리스트에 재생 가능한
        // 콘텐츠가 하나도 없는 경우인데, 지금 나오는 게 있다면 그걸 끄는 것보다
        // 유지하는 쪽이 안전하다. 여기서 applyContents([]) 를 부르면
        // **PLAYLIST_EMPTY 경고가 30초마다 나가 그날치 로그 상한을 태워버린다.**
        if (
          nextContents === null ||
          (nextContents.length === 0 && contentsRef.current.length > 0)
        ) {
          if (emptyKeptSignatureRef.current !== shadowSignatureRef.current) {
            emptyKeptSignatureRef.current = shadowSignatureRef.current;

            void sendDeviceLog({
              deviceId,
              eventType: "SCHEDULE_EMPTY_KEPT",
              level: "warn",
              message: "편성상 지금 틀 것이 없어 직전 재생을 유지합니다",
              payload: {
                scheduleEntryCount: scheduleEntriesRef.current.length,
                deviceLocalTime: formatLocalDateTime(new Date()),
              },
            });
          }

          return;
        }

        // ★ 바뀐 게 없으면 여기서 끝낸다.
        //
        // applyContents 는 목록이 같아도 setContents/setStatus 를 호출하는데,
        // 그러면 **30초마다 리렌더가 한 번씩 도는** 셈이 된다. 셋탑박스에서
        // 아무 의미 없는 리렌더는 그 자체가 비용이다. 재생 중에는 이 경로가
        // 거의 항상 "변화 없음"이므로 반드시 먼저 걸러낸다.
        const nextSignature = getContentsSignature(nextContents);

        if (
          contentsRef.current.length > 0 &&
          nextSignature === contentsSignatureRef.current
        ) {
          return;
        }

        applyContents(nextContents, {
          reason: "schedule",
          isInitialLoad: false,
          hasExistingContents: contentsRef.current.length > 0,
        });
      } catch (error) {
        // 반영에 실패하면 지금 나오던 것이 그대로 남는다. 그게 안전한 쪽이다.
        console.log("[SCHEDULE] apply failed:", error);
      }
    };

    evaluate();
    const timer = setInterval(evaluate, SCHEDULE_SHADOW_INTERVAL);

    return () => {
      clearInterval(timer);
    };
  }, [applyContents, deviceId, selectContentsForNow]);

  if (status === "loading") {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" />
        <Text style={styles.message}>콘텐츠를 불러오는 중...</Text>
      </View>
    );
  }

  if (status === "empty") {
    return (
      <View style={styles.center}>
        <Text style={styles.title}>재생할 콘텐츠가 없습니다.</Text>
        <Text style={styles.message}>
          관리자 페이지에서 플레이리스트를 연결해주세요.
        </Text>
      </View>
    );
  }

  if (status === "error") {
    return (
      <View style={styles.center}>
        <Text style={styles.errorTitle}>콘텐츠 조회 오류</Text>
        <Text style={styles.message}>{errorMessage}</Text>
        <Text style={styles.subMessage}>30초 후 자동으로 다시 조회합니다.</Text>

        <Pressable style={styles.secondaryButton} onPress={onLogout}>
          <Text style={styles.secondaryButtonText}>로그인으로 돌아가기</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View style={styles.root}>
      {backImageUrl ? (
        <Image
          source={{ uri: backImageUrl }}
          style={[styles.media, styles.backgroundImage]}
          resizeMode="contain"
          fadeDuration={0}
          onLoad={() => {
            backImageReadyRef.current = true;
          }}
          onError={(event) =>
            handleImageError(backImageUrl, event.nativeEvent, "back")
          }
        />
      ) : null}

      {frontImageUrl ? (
        <Animated.Image
          source={{ uri: frontImageUrl }}
          style={[
            styles.media,
            styles.frontImage,
            { opacity: frontImageOpacityRef.current },
          ]}
          resizeMode="contain"
          fadeDuration={0}
          onLoadEnd={handleFrontImageLoaded}
          onError={(event) =>
            handleImageError(frontImageUrl, event.nativeEvent, "front")
          }
        />
      ) : null}

      {hasVideoContent || videoVisible ? (
        <VideoView
          style={[
            styles.media,
            videoVisible ? styles.visibleMedia : styles.hiddenMedia,
          ]}
          player={player}
          nativeControls={false}
          contentFit="contain"
          surfaceType="textureView"
          fullscreenOptions={{ enable: true }}
        />
      ) : null}

      {showOfflineNotice ? (
        <View style={styles.noticeOverlay}>
          <Text style={styles.title}>네트워크 연결을 확인해주세요</Text>

          <Text style={styles.message}>
            인터넷에 연결되면 자동으로 재생을 다시 시작합니다.
          </Text>

          <Text style={styles.subMessage}>기기 번호 {deviceId}</Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: "#000",
  },
  media: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: "#000",
  },
  backgroundImage: {
    opacity: 1,
    zIndex: 1,
  },
  frontImage: {
    zIndex: 2,
  },
  visibleMedia: {
    opacity: 1,
    zIndex: 3,
  },
  hiddenMedia: {
    opacity: 0,
    zIndex: 0,
  },
  center: {
    flex: 1,
    backgroundColor: "#000",
    alignItems: "center",
    justifyContent: "center",
    padding: 32,
  },
  noticeOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: "#000",
    alignItems: "center",
    justifyContent: "center",
    padding: 32,
    zIndex: 5,
  },
  title: {
    color: "#FFFFFF",
    fontSize: 28,
    fontWeight: "700",
    marginBottom: 12,
  },
  errorTitle: {
    color: "#FF6B6B",
    fontSize: 28,
    fontWeight: "700",
    marginBottom: 12,
  },
  message: {
    color: "#FFFFFF",
    fontSize: 18,
    textAlign: "center",
    lineHeight: 26,
  },
  subMessage: {
    marginTop: 10,
    color: "#BBBBBB",
    fontSize: 15,
    textAlign: "center",
  },
  secondaryButton: {
    marginTop: 24,
    height: 50,
    paddingHorizontal: 24,
    borderRadius: 12,
    backgroundColor: "#374151",
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryButtonText: {
    color: "#FFFFFF",
    fontSize: 18,
    fontWeight: "600",
  },
});
