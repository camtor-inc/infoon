/**
 * 기기 상태·로그를 **우리 서버(camtor-server)로도** 보냅니다 — 트랙 A3-1 (2026-12-07).
 *
 * 지금은 Firestore 에 쓰고, 서버가 한 시간마다 그것을 복사해 갑니다(A2 다리).
 * Firestore 를 빼려면 앱이 서버로 직접 보내야 합니다. 바로 끊지 않고
 * **양쪽에 다 보내는 기간**을 둡니다(이중 전송). 서버가 로그마다 Firestore
 * 문서 id 와 같은 중복 키를 계산하므로, 같은 로그가 두 길로 들어와도
 * 한 번만 저장됩니다. 확인되면 Firestore 쪽을 끊습니다.
 *
 * 계약: claude/A2-기기상태로그-다리-20261202.md 의 "A3 계약"
 *   POST /digital_board/telemetry/status/{deviceId}   상태 객체 그대로
 *   POST /digital_board/telemetry/logs                { logs: [...] } 최대 200
 *
 * 가져온 방어 (firebaseLogger 와 같은 이유)
 *   1. 타임아웃 — 막힌 학교망에서 요청이 끝나지 않는 일이 있었습니다
 *   2. 60초 모아 보내기 — 로그 한 줄마다 요청하지 않습니다
 *   3. 상한 — 무엇을 보낼지는 firebaseLogger 의 필터·하루 상한을 그대로 따릅니다.
 *      대기열도 1,000건을 넘으면 오래된 것부터 버립니다
 *
 * **실패해도 아무것도 멈추지 않습니다.** 모든 오류를 여기서 삼킵니다.
 * 재생·명령 처리·Firestore 쓰기를 기다리게 하지 않습니다.
 *
 * 주소는 콘텐츠 요청이 지금 쓰고 있는 쪽(1순위/2순위)을 따라갑니다. 이 요청의
 * 실패로 그 선택을 바꾸지는 않습니다 — 텔레메트리 때문에 콘텐츠 주소가
 * 흔들리면 안 됩니다.
 */

import AsyncStorage from "@react-native-async-storage/async-storage";

import { getActiveApiBase, withTimeout } from "./apiClient";
import { getLogContext } from "./logContext";
import { getSavedAuth } from "./storage";

/** 끄려면 false 로 바꿔 OTA. 서버 쪽 문제로 기기가 영향을 받을 일은 없지만, 손잡이는 둡니다. */
const SERVER_TELEMETRY_ENABLED = true;

const FLUSH_INTERVAL_MS = 60_000;
const MAX_BATCH = 200; // 서버 상한과 같음
const MAX_QUEUE = 1_000;
const REQUEST_TIMEOUT_MS = 10_000;

type LogEntry = Record<string, unknown>;

let queue: LogEntry[] = [];
let flushing = false;
let timer: ReturnType<typeof setTimeout> | null = null;

/**
 * 대기열을 디스크에도 둡니다 (12/09).
 *
 * 50% 배포 뒤 대조에서 새 판 기기의 로그 중 Firestore 에만 들어온 것이
 * 24시간에 9건 있었습니다. 전부 **앱이 내려가기 직전**(APP_BACKGROUNDED,
 * 업데이트 확인 직후, 망 끊김 중)이었습니다. Firestore SDK 는 바로 쓰는데
 * 여기는 60초를 모아 보내므로, 그 사이 전원이 꺼지거나 앱이 다시 뜨면
 * 메모리의 대기열이 사라졌습니다. Firestore 쓰기를 끊으면(A3-2) 그 로그는
 * 아무 데도 남지 않습니다.
 *
 * 다시 보내도 안전합니다. 서버가 로그마다 중복 키를 계산해 한 번만 저장합니다.
 */
const PERSIST_KEY = "infoon.serverLogQueue.v1";
const PERSIST_MAX = 300; // 디스크에는 최근 것만. AsyncStorage 상한을 먹지 않게
const PERSIST_DELAY_MS = 2_000;

let restored = false;
let persistTimer: ReturnType<typeof setTimeout> | null = null;

/** 앱이 곧 내려가거나 다시 뜰 수 있는 로그. 모으지 않고 바로 보냅니다. */
const URGENT_EVENTS = new Set([
  "APP_BACKGROUNDED",
  "UPDATE_AVAILABLE",
  "UPDATE_FETCHED",
]);

function persistSoon() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void persistNow();
  }, PERSIST_DELAY_MS);
}

async function persistNow() {
  try {
    if (queue.length === 0) await AsyncStorage.removeItem(PERSIST_KEY);
    else
      await AsyncStorage.setItem(
        PERSIST_KEY,
        JSON.stringify(queue.slice(-PERSIST_MAX)),
      );
  } catch {
    /* 디스크가 안 돼도 메모리 대기열로 계속 */
  }
}

/** 지난번에 못 보낸 것을 되살립니다. 앱이 뜬 뒤 첫 로그 때 한 번. */
async function restoreOnce() {
  if (restored) return;
  restored = true;
  try {
    const raw = await AsyncStorage.getItem(PERSIST_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (!Array.isArray(saved) || saved.length === 0) return;
    queue = [...saved.slice(-PERSIST_MAX), ...queue];
    if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
    console.log("[SERVER_LOG_RESTORED]", saved.length);
    scheduleFlush();
  } catch {
    /* 깨진 값이면 버린다 */
  }
}

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP_${status}`);
  }
}

async function post(path: string, token: string, body: unknown) {
  const res = await withTimeout(
    fetch(`${getActiveApiBase()}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    }),
    REQUEST_TIMEOUT_MS,
    `TELEMETRY_${path}`,
  );
  if (res.status === 401) {
    // 토큰이 막혔습니다. 새로 받아 두면 다음 보내기 때 저장소에서 읽습니다.
    void import("./authRefresh").then((m) => m.refreshToken("telemetry_401"));
  }
  if (!res.ok) throw new HttpError(res.status);
}

/**
 * 다시 보내도 소용없는 실패인가. 그러면 그 묶음은 버립니다(무한 재시도 방지).
 *
 * 401 은 버리지 않습니다(12/10). 토큰을 새로 받으면(authRefresh.ts) 다음
 * 보내기 때 저장소에서 새 토큰을 읽어 그대로 나갑니다. 대기열은 상한이 있어
 * 끝없이 쌓이지 않습니다.
 */
function isPermanent(error: unknown) {
  if (!(error instanceof HttpError)) return false; // 망·타임아웃은 다시
  const s = error.status;
  return s >= 400 && s < 500 && s !== 401 && s !== 408 && s !== 429;
}

function clip(value: unknown, max: number) {
  if (value === null || value === undefined) return value;
  const text = String(value);
  return text.length > max ? text.slice(0, max) : text;
}

function isNumericDeviceId(deviceId: unknown) {
  return /^\d{1,10}$/.test(String(deviceId ?? ""));
}

function scheduleFlush() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    void flushServerLogs();
  }, FLUSH_INTERVAL_MS);
}

/**
 * 로그 한 건을 대기열에. firebaseLogger.sendDeviceLog 가 필터·하루 상한을
 * 통과한 것만 넘깁니다. `createdAt`(Firestore 서버 시각 표식)은 빼고 넘기세요.
 */
export function enqueueServerLog(entry: LogEntry) {
  if (!SERVER_TELEMETRY_ENABLED) return;
  if (!isNumericDeviceId(entry.deviceId)) return; // 서버가 422 로 거절합니다

  // 서버 상한(메시지·주소 2,000자, 이벤트 이름 100자)을 넘으면 **묶음 전체가**
  // 422 로 거절됩니다. 긴 오류 메시지 한 줄 때문에 199건이 버려지지 않게 자릅니다.
  // ctx: 장애 진단 정보(logContext.ts). 서버로 가는 사본에만 붙입니다 -
  // 중복 키는 기기·시각·종류라 ctx 가 달라도 같은 로그로 봅니다.
  let ctx: unknown = null;
  try {
    ctx = getLogContext();
  } catch {
    ctx = null;
  }

  queue.push({
    ...entry,
    ctx,
    eventType: clip(entry.eventType, 100),
    message: clip(entry.message, 2000),
    url: clip(entry.url, 2000),
  });
  if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);

  void restoreOnce();

  const urgent =
    entry.level === "error" || URGENT_EVENTS.has(String(entry.eventType));

  if (urgent) {
    // 디스크에 먼저. 보내기 전에 전원이 내려가도 다음 부팅에 보낸다.
    void persistNow();
    void flushServerLogs();
  } else {
    persistSoon();
    if (queue.length >= MAX_BATCH) void flushServerLogs();
    else scheduleFlush();
  }
}

export async function flushServerLogs() {
  if (!SERVER_TELEMETRY_ENABLED || flushing || queue.length === 0) return;
  flushing = true;

  try {
    const { token } = await getSavedAuth();
    if (!token) return; // 로그인 전. 대기열은 두고 다음에

    const batch = queue.slice(0, MAX_BATCH);
    try {
      await post("/digital_board/telemetry/logs", token, { logs: batch });
      queue.splice(0, batch.length);
      void persistNow();
    } catch (error) {
      if (isPermanent(error)) {
        queue.splice(0, batch.length);
        void persistNow();
        console.log("[SERVER_LOG_DROPPED]", String(error), batch.length);
      } else {
        console.log("[SERVER_LOG_RETRY]", String(error));
      }
    }
  } catch (error) {
    console.log("[SERVER_LOG_FAILED]", error);
  } finally {
    flushing = false;
    if (queue.length > 0) scheduleFlush();
  }
}

/**
 * 상태 한 번. 기다리지 않아도 됩니다(실패는 삼킴).
 *
 * **망 오류면 30초 뒤 한 번 더 보냅니다 (12/10).** Firestore SDK 는 못 보낸
 * 쓰기를 붙들고 있다가 망이 돌아오면 보내 줬습니다. Firestore 를 끊으면
 * (A3-2) 그 역할이 없어져, 하트비트 하나를 놓치면 다음 하트비트(15분)까지
 * 어드민에 "정지" 처럼 보입니다. 더 새 상태가 오면 그것으로 갈아 끼웁니다 -
 * 옛 상태를 늦게 보내 새 상태를 덮지 않게.
 */
const STATUS_RETRY_MS = 30_000;
let pendingStatus: { deviceId: string; status: Record<string, unknown> } | null = null;
let statusRetryTimer: ReturnType<typeof setTimeout> | null = null;

async function sendStatusOnce(deviceId: string, status: Record<string, unknown>) {
  const { token } = await getSavedAuth();
  if (!token) throw new Error("NO_TOKEN");
  await post(`/digital_board/telemetry/status/${deviceId}`, token, status);
}

function scheduleStatusRetry() {
  if (statusRetryTimer) return;
  statusRetryTimer = setTimeout(() => {
    statusRetryTimer = null;
    const job = pendingStatus;
    pendingStatus = null;
    if (!job) return;
    sendStatusOnce(job.deviceId, job.status).catch((error) => {
      // 한 번만 더. 그 뒤는 다음 하트비트에 맡깁니다(끝없이 쌓지 않게).
      console.log("[SERVER_STATUS_RETRY_FAILED]", String(error));
    });
  }, STATUS_RETRY_MS);
}

export async function postServerStatus(deviceId: string, status: Record<string, unknown>) {
  if (!SERVER_TELEMETRY_ENABLED || !isNumericDeviceId(deviceId)) return;

  // 새 상태가 나가면 기다리던 옛 상태는 버립니다.
  pendingStatus = null;

  try {
    await sendStatusOnce(deviceId, status);
  } catch (error) {
    console.log("[SERVER_STATUS_FAILED]", String(error));
    if (!isPermanent(error) && String(error) !== "Error: NO_TOKEN") {
      pendingStatus = { deviceId, status };
      scheduleStatusRetry();
    }
  }
}
