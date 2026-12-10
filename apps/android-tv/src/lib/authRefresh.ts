import { setAuthHooks, setTokenSwap } from "./apiClient";
import { login } from "./authApi";
import { sendDeviceLog } from "./firebaseLogger";
import { getSavedAuth, saveToken } from "./storage";

/**
 * 저장된 학교 계정으로 다시 로그인해 새 토큰을 받습니다 — JWT 교체 2단계 (12/10).
 *
 * 서버가 JWT 비밀값을 바꿨습니다(옛 값은 git 기록에 남아 위조가 가능했음).
 * 옛 토큰은 학교 계정이면 한동안 받아 주지만, 마지막에 옛 값을 지우려면
 * 기기가 전부 새 토큰으로 넘어와 있어야 합니다. 셋톱박스는 로그인할 때
 * 계정을 저장해 두므로(storage.ts) 사람 손 없이 넘어올 수 있습니다.
 *
 * 언제
 *   - 응답에 `X-Token-Legacy: 1` 이 붙어 왔을 때(옛 토큰을 쓰는 중)
 *   - 401 을 받았을 때(그 요청은 새 토큰으로 한 번 다시 보냅니다)
 *
 * 조심하는 것
 *   - 10분에 한 번까지. 헤더는 요청마다 붙어 오므로 안 막으면 로그인이 쏟아집니다
 *   - 실패(비밀번호가 바뀐 경우 등)하면 한 시간 쉽니다. 서버는 이메일별로
 *     15분에 10번 실패하면 로그인을 막습니다(login_guard) — 그 계정을 쓰는
 *     같은 학교 다른 기기까지 막히면 안 됩니다
 *   - 실패해도 아무것도 멈추지 않습니다. 받아 둔 것으로 계속 틉니다
 */

const MIN_INTERVAL_MS = 10 * 60_000;
const FAIL_BACKOFF_MS = 60 * 60_000;

let inFlight: Promise<string | null> | null = null;
let lastAttemptAt = 0;
let lastFailAt = 0;

function tokenFrom(res: any): string {
  if (res?.data?.token) return String(res.data.token);
  if (res?.token) return String(res.token);
  return "";
}

export function refreshToken(reason: string): Promise<string | null> {
  if (inFlight) return inFlight;

  const now = Date.now();
  if (now - lastAttemptAt < MIN_INTERVAL_MS) return Promise.resolve(null);
  if (lastFailAt && now - lastFailAt < FAIL_BACKOFF_MS) return Promise.resolve(null);
  lastAttemptAt = now;

  inFlight = (async () => {
    const saved = await getSavedAuth();
    if (!saved.email || !saved.password) return null;

    try {
      const res = await login(saved.email, saved.password);
      const token = tokenFrom(res);
      if (!token) throw new Error("NO_TOKEN_IN_LOGIN_RESPONSE");

      await saveToken(token);
      setTokenSwap(saved.token, token);

      void sendDeviceLog({
        deviceId: saved.deviceId,
        eventType: "TOKEN_REFRESHED",
        level: "info",
        message: "다시 로그인해 새 토큰을 받았습니다",
        payload: { reason },
      });
      return token;
    } catch (error) {
      lastFailAt = Date.now();
      void sendDeviceLog({
        deviceId: saved.deviceId,
        eventType: "TOKEN_REFRESH_FAILED",
        level: "warn",
        message: "다시 로그인하지 못했습니다(받아 둔 것으로 계속)",
        payload: { reason, error: String(error) },
      });
      return null;
    }
  })().finally(() => {
    inFlight = null;
  });

  return inFlight;
}

let installed = false;

/** 앱이 뜰 때 한 번. PlayerScreen 이 import 하면서 부릅니다. */
export function installAuthRefresh() {
  if (installed) return;
  installed = true;
  setAuthHooks({
    onLegacyToken: () => {
      void refreshToken("legacy_header");
    },
    onUnauthorized: () => refreshToken("http_401"),
  });
}
