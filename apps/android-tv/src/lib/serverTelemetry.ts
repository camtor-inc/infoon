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

import { getActiveApiBase, withTimeout } from "./apiClient";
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
  if (!res.ok) throw new HttpError(res.status);
}

/** 다시 보내도 소용없는 실패인가. 그러면 그 묶음은 버립니다(무한 재시도 방지). */
function isPermanent(error: unknown) {
  if (!(error instanceof HttpError)) return false; // 망·타임아웃은 다시
  const s = error.status;
  return s >= 400 && s < 500 && s !== 408 && s !== 429;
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
  queue.push({
    ...entry,
    eventType: clip(entry.eventType, 100),
    message: clip(entry.message, 2000),
    url: clip(entry.url, 2000),
  });
  if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);

  if (queue.length >= MAX_BATCH) void flushServerLogs();
  else scheduleFlush();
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
    } catch (error) {
      if (isPermanent(error)) {
        queue.splice(0, batch.length);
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

/** 상태 한 번. 기다리지 않아도 됩니다(실패는 삼킴). */
export async function postServerStatus(deviceId: string, status: Record<string, unknown>) {
  if (!SERVER_TELEMETRY_ENABLED || !isNumericDeviceId(deviceId)) return;
  try {
    const { token } = await getSavedAuth();
    if (!token) return;
    await post(`/digital_board/telemetry/status/${deviceId}`, token, status);
  } catch (error) {
    console.log("[SERVER_STATUS_FAILED]", String(error));
  }
}
