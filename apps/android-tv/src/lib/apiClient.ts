import {
  API_BASE_URL,
  API_FALLBACK_BASE_URL,
  REQUEST_TIMEOUT,
} from "../constants/api";

type FetchJsonOptions = {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  body?: string;
};

function serializeError(error: unknown) {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function withTimeout<T>(
  promise: Promise<T>,
  ms = REQUEST_TIMEOUT,
  label = "REQUEST",
): Promise<T> {
  return new Promise((resolve, reject) => {
    let done = false;

    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error(`${label}_TIMEOUT`));
    }, ms);

    promise
      .then((value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      })
      .catch((error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(error);
      });
  });
}

/**
 * 1순위 프록시, 2순위 Rails 직결. constants/api.ts 의 설명 참고.
 */
const API_BASES = [API_BASE_URL, API_FALLBACK_BASE_URL] as const;

/**
 * 마지막으로 성공한 주소. 한 번 넘어가면 그쪽을 계속 쓴다.
 *
 * 매 요청마다 1순위부터 다시 시도하면, 프록시가 죽어 있는 동안 **모든 요청이
 * 타임아웃 20초를 먼저 먹고** 시작한다. 조회 한 번이 40초가 되고 부팅 화면이
 * 그만큼 길어진다.
 */
let activeBaseIndex = 0;

export function getActiveApiBase() {
  return API_BASES[activeBaseIndex];
}

/**
 * 주소를 바꿔서 될 일인지.
 *
 * 인증 실패는 어느 주소로 가도 같다. 여기서 폴백하면 토큰이 틀린 기기가
 * 요청마다 두 배로 서버를 때린다. 401·403 은 그대로 던진다.
 */
function isWorthRetryingOnOtherBase(error: unknown) {
  const message = serializeError(error);

  if (message.includes("HTTP_401")) return false;
  if (message.includes("HTTP_403")) return false;

  return true;
}

async function requestOnce<T>(
  baseUrl: string,
  path: string,
  token?: string | null,
  options?: FetchJsonOptions,
): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(options?.headers || {}),
  };

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await withTimeout(
    fetch(`${baseUrl}${path}`, {
      method: options?.method || "GET",
      headers,
      body: options?.body,
    }),
    REQUEST_TIMEOUT,
    `FETCH_${path}`,
  );

  // 본문 수신에도 타임아웃이 필요하다.
  //
  // withTimeout 은 fetch 프라미스만 감싼다. 서버가 헤더만 보내고 본문을
  // 끊지 않은 채 멈추면(느린 프록시, 중간 장비의 half-open 연결) 여기서
  // 영원히 대기하고, loadPlaylist 의 프라미스가 끝나지 않아 화면이
  // "콘텐츠를 불러오는 중..." 에 고정된다. 그 상태에는 재시도도 워치독도 없다.
  const text = await withTimeout(res.text(), REQUEST_TIMEOUT, `BODY_${path}`);

  let data: unknown = null;

  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  if (!res.ok) {
    console.log("[API] HTTP error:", {
      baseUrl,
      path,
      status: res.status,
      responseText: typeof text === "string" ? text.slice(0, 500) : "",
    });

    throw new Error(`HTTP_${res.status}`);
  }

  return data as T;
}

export async function fetchJson<T = unknown>(
  path: string,
  token?: string | null,
  options?: FetchJsonOptions,
): Promise<T> {
  // 지금 쓰던 주소부터. 실패하면 나머지 하나.
  const order =
    activeBaseIndex === 0 ? ([0, 1] as const) : ([1, 0] as const);

  let lastError: unknown = new Error("NO_API_BASE");

  for (const index of order) {
    try {
      const data = await requestOnce<T>(
        API_BASES[index],
        path,
        token,
        options,
      );

      if (activeBaseIndex !== index) {
        activeBaseIndex = index;
        console.log("[API] base switched:", {
          to: API_BASES[index],
          path,
        });
      }

      return data;
    } catch (error) {
      lastError = error;

      if (!isWorthRetryingOnOtherBase(error)) throw error;

      console.log("[API] request failed:", {
        baseUrl: API_BASES[index],
        path,
        error: serializeError(error),
      });
    }
  }

  throw lastError;
}

export function toApiErrorMessage(error: unknown) {
  return serializeError(error);
}
