import { API_BASE_URL, REQUEST_TIMEOUT } from "../constants/api";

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

export async function fetchJson<T = unknown>(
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
    fetch(`${API_BASE_URL}${path}`, {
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
      path,
      status: res.status,
      responseText: typeof text === "string" ? text.slice(0, 500) : "",
    });

    throw new Error(`HTTP_${res.status}`);
  }

  return data as T;
}

export function toApiErrorMessage(error: unknown) {
  return serializeError(error);
}