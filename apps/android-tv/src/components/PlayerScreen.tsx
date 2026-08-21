import { Pusher, PusherEvent } from "@pusher/pusher-websocket-react-native";
import NetInfo from "@react-native-community/netinfo";
import { useEventListener } from "expo";
import * as Updates from "expo-updates";
import { useVideoPlayer, VideoView } from "expo-video";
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

import { fetchDevices } from "../lib/deviceApi";
import { sendDeviceLog, updateDeviceStatus } from "../lib/firebaseLogger";
import { extractContentsForDevice } from "../lib/playlist";
import {
  getVideoAutoReloadState,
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
const ERROR_RETRY_DELAY = 30000;

// "재생할 콘텐츠가 없습니다" 상태에서 다시 조회해보는 간격.
// 백엔드 부하를 생각해 넉넉하게 잡는다(기기 40대 x 하루 288회).
const EMPTY_RETRY_DELAY = 5 * 60 * 1000;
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

const PUSHER_KEY =
  process.env.EXPO_PUBLIC_PUSHER_KEY || "a707a1d344893077c43d";
const PUSHER_CLUSTER = process.env.EXPO_PUBLIC_PUSHER_CLUSTER || "ap3";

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

function getAppStatusPayload() {
  return {
    channel: Updates.channel ?? null,
    runtimeVersion: Updates.runtimeVersion ?? null,
    updateId: Updates.updateId ?? null,
    isEmbeddedLaunch: Updates.isEmbeddedLaunch ?? null,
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
    return { stringAttempt: parseQuberResponse(stringAttempt), booleanAttempt: null };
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

  if (eventName === "quber_command" && eventData && typeof eventData === "object") {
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

export function PlayerScreen({ token, deviceId, onLogout }: PlayerScreenProps) {
  const [status, setStatus] = useState<PlayerStatus>("loading");
  const [, setContents] = useState<ContentItem[]>([]);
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
  const pendingImageRef = useRef<{
    seq: number;
    url: string;
    durationMs: number;
  } | null>(null);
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

  const loadPlaylistRef = useRef<(reason?: string) => Promise<void>>(
    async () => {},
  );

  const handleNativeCommandRef = useRef<
    (eventName: string, eventData: unknown, channelName: string) => Promise<void>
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

      const delayMs = willBeSameIndex
        ? Math.min(
            NEXT_DELAY * 2 ** sameIndexRetryRef.current,
            SAME_INDEX_RETRY_MAX_DELAY,
          )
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
        scheduleIndexChange((currentIndexRef.current + 1) % list.length, reason);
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
      setFrontImageUrl("");
      setBackImageFailed(false);
      sameIndexRetryRef.current = 0;
      frontImageOpacityRef.current.setValue(0);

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

      if (!hadPreviousImage) {
        completeImageTransition(pending.url, pending.durationMs, pending.seq);
        return;
      }

      frontImageOpacityRef.current.setValue(0);

      Animated.timing(frontImageOpacityRef.current, {
        toValue: 1,
        duration: 100,
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (!finished) return;
        if (playSeqRef.current !== pending.seq) return;

        completeImageTransition(pending.url, pending.durationMs, pending.seq);
      });
    },
    [completeImageTransition],
  );

  const handleFrontImageLoaded = useCallback(() => {
    // onLoadEnd 직후 바로 교체하면 일부 Android TV에서 한 프레임 튈 수 있어서
    // 다음 프레임에 100ms micro fade를 시작한다.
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
      const duration = Number(item.duration || IMAGE_DURATION_SECONDS);
      const durationMs = Math.max(1, duration) * 1000;

      currentImageDurationMsRef.current = durationMs;

      console.log("[PLAYER] play image:", {
        url,
        duration,
      });

      await prefetchImage(url, seq, "play_image");

      if (playSeqRef.current !== seq) return;

      setStatus("playing");

      pendingImageRef.current = {
        seq,
        url,
        durationMs,
      };

      if (pendingImageFallbackTimerRef.current) {
        clearTimeout(pendingImageFallbackTimerRef.current);
      }

      // 같은 URL이 반복되거나 특정 Android TV에서 onLoadEnd가 누락되는 경우를 대비한다.
      // 기존 back image는 유지되므로 fallback이 동작해도 검정 화면으로 비우지는 않는다.
      pendingImageFallbackTimerRef.current = setTimeout(() => {
        commitPendingImage("fallback_timeout");
      }, 1500);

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

        await player.replaceAsync({
          uri: url,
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

        setVideoVisibleSafely(false);
        setImageUrlSafely("");
        setStatus("loading");
      }

      setErrorMessage("");

      try {
        const response = await fetchDevices(token);
        const nextContents = extractContentsForDevice(response, deviceId);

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
            setStatus("empty");
          }

          return;
        }

        // 어드민에서 콘텐츠를 바꾸고 새로고침을 눌러도, 지금까지는 목록만 조용히
        // 교체되고 화면은 "현재 콘텐츠가 끝날 때"까지 그대로였다. 콘텐츠가 1개인
        // 플레이리스트에서는 끝나는 시점이 없어서 사실상 영영 반영되지 않았다.
        // 목록이 실제로 바뀐 경우에는 처음부터 다시 재생해서 즉시 반영한다.
        // 정렬해서 비교한다. 백엔드가 플레이리스트/콘텐츠 순서를 매번 같은 순서로
        // 돌려준다는 보장이 없는데, 순서만 달라진 것을 "변경"으로 보면 새로고침마다
        // 재생이 처음으로 돌아가 버린다. 추가·삭제·교체는 정렬해도 잡힌다.
        const nextSignature = nextContents
          .map(
            (content) => `${content.type}:${content.url}:${content.duration}`,
          )
          .sort()
          .join("|");

        const isChanged = nextSignature !== contentsSignatureRef.current;

        contentsSignatureRef.current = nextSignature;
        contentsRef.current = nextContents;
        setContents(nextContents);

        if (isInitialLoad || !hasExistingContents) {
          currentIndexRef.current = 0;
          setCurrentIndex(0);
          setStatus("playing");
          return;
        }

        if (!isChanged) {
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
      clearTimers,
      clearVideo,
      deviceId,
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
        console.log("[NATIVE COMMAND] reload-app failed:", getErrorMessage(error));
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
          await saveVideoAutoReloadState(now, autoReloadCountTodayRef.current);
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
          console.log(
            "[PLAYER] auto reload failed:",
            getErrorMessage(error),
          );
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
            await checkAndApplyUpdateRef.current("native_check_update", eventData);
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
    const timer = setInterval(() => {
      if (statusSnapshotRef.current.pusherConnected) return;
      if (!networkStateRef.current.isConnected) return;

      void reconnectPusherRef.current("watchdog");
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

      // 복귀했으면 Pusher 는 재생 상태와 무관하게 먼저 확인한다.
      void reconnectPusherRef.current("app_resumed");

      if (statusSnapshotRef.current.status !== "playing") return;

      const now = Date.now();

      if (now - lastResumeReplayAtRef.current < APP_RESUME_REPLAY_MIN_INTERVAL) {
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
          checkedAtClient: Date.now(),
        },
      };
    };
  }, [deviceId]);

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
    const hasVisibleImage = (!!backImageUrl && !backImageFailed) || !!frontImageUrl;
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
  }, [
    isOffline,
    videoVisible,
    backImageUrl,
    frontImageUrl,
    backImageFailed,
  ]);

  useEffect(() => {
    if (status !== "error") return;

    const timer = setTimeout(() => {
      void loadPlaylist("error_auto_retry");
    }, ERROR_RETRY_DELAY);

    return () => {
      clearTimeout(timer);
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
      } catch (error) {
        const message = getErrorMessage(error);

        console.log("[PUSHER] setup failed:", message);

        if (!isMounted) return;

        setPusherConnected(false);

        isPusherSetupRef.current = false;
        pusherSetupKeyRef.current = null;

        void sendDeviceLog({
          deviceId: normalizedDeviceId,
          eventType: "PUSHER_SETUP_ERROR",
          level: "warn",
          message,
          payload: {
            channelNames,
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
    };
  }, [deviceId]);

  useEventListener(player, "playingChange", ({ isPlaying }) => {
    if (!isPlaying) return;

    const seq = preparingVideoSeqRef.current || activeVideoSeqRef.current;

    if (!seq || playSeqRef.current !== seq) {
      console.log("[PLAYER] ignored stale playingChange");
      return;
    }

    if (activeContentTypeRef.current !== "video") {
      console.log("[PLAYER] ignored playingChange while active content is not video");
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

    setVideoVisibleSafely(true);
    setImageUrlSafely("");
    unlockTransition();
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
      console.log("[PLAYER] single video content. replay in place");

      // 여기까지 왔다는 건 네이티브 loop 가 동작하지 않은 기기라는 뜻이다.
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

      // loop 가 켜져 있으면 애초에 이 이벤트가 오지 않는다. 여기까지 왔다는 건
      // 루프가 동작하지 않은 것이므로 플레이어를 새로 세팅하지 않고
      // 되감아서 다시 재생한다(플레이어를 다시 만들면 화면이 깜빡인다).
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

        console.log("[PLAYER] single video replay did not start. reload current");

        void sendDeviceLog({
          deviceId,
          eventType: "SINGLE_VIDEO_RELOAD",
          level: "warn",
          message: "single video replay did not start. reloading current content",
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
      if (activeContentTypeRef.current !== "image") return;
      if (isTransitioningRef.current) return;
      if (!contentsRef.current.length) return;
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
  }, [deviceId, goNext, status]);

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
        <Text style={styles.subMessage}>
          30초 후 자동으로 다시 조회합니다.
        </Text>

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