import AsyncStorage from "@react-native-async-storage/async-storage";
import { STORAGE_KEYS } from "../constants/keys";
import { formatLocalDate } from "./timeSchedule";

export async function getSavedAuth() {
  const [token, deviceId, email, password, user] = await Promise.all([
    AsyncStorage.getItem(STORAGE_KEYS.TOKEN),
    AsyncStorage.getItem(STORAGE_KEYS.DEVICE_ID),
    AsyncStorage.getItem(STORAGE_KEYS.EMAIL),
    AsyncStorage.getItem(STORAGE_KEYS.PASSWORD),
    AsyncStorage.getItem(STORAGE_KEYS.USER),
  ]);

  return {
    token: token || "",
    deviceId: deviceId || "",
    email: email || "",
    password: password || "",
    user: user ? JSON.parse(user) : null,
  };
}

/** 토큰만 바꿉니다(다시 로그인해 새 토큰을 받았을 때). */
export async function saveToken(token: string) {
  await AsyncStorage.setItem(STORAGE_KEYS.TOKEN, token);
}

export async function saveAuth(payload: {
  token: string;
  deviceId: string;
  email: string;
  password: string;
  user: unknown;
  orientation: string;
}) {
  await Promise.all([
    AsyncStorage.setItem(STORAGE_KEYS.TOKEN, payload.token),
    AsyncStorage.setItem(STORAGE_KEYS.DEVICE_ID, payload.deviceId),
    AsyncStorage.setItem(STORAGE_KEYS.EMAIL, payload.email),
    AsyncStorage.setItem(STORAGE_KEYS.PASSWORD, payload.password),
    AsyncStorage.setItem(STORAGE_KEYS.USER, JSON.stringify(payload.user || {})),
    AsyncStorage.setItem(STORAGE_KEYS.ORIENTATION, payload.orientation),
  ]);
}

/**
 * 서버에 마지막으로 올린 화면 방향.
 *
 * 같은 값을 매번 올리지 않기 위한 것이다. 읽기 실패는 빈 문자열로 보고,
 * 그러면 한 번 더 올린다 — 중복 전송이 안 올리는 것보다 낫다.
 */
export async function getSavedOrientation(): Promise<string> {
  try {
    return (await AsyncStorage.getItem(STORAGE_KEYS.ORIENTATION)) || "";
  } catch (error) {
    console.log("[STORAGE] read orientation failed:", error);
    return "";
  }
}

export async function saveOrientation(value: string) {
  try {
    await AsyncStorage.setItem(STORAGE_KEYS.ORIENTATION, value);
  } catch (error) {
    console.log("[STORAGE] save orientation failed:", error);
  }
}

export type VideoAutoReloadState = {
  /** 마지막 자동 재시작 시각(ms). 없으면 0. */
  at: number;
  /** 그날 자동 재시작한 횟수. */
  count: number;
  /** count 가 어느 날짜의 것인지(YYYY-MM-DD). */
  day: string;
};

/**
 * 자동 재시작 횟수의 기준 날짜.
 *
 * **기기 로컬(KST) 기준이어야 한다.** 예전에는 `toISOString()` 이라 UTC 기준
 * 이었고, 하루가 KST 09:00 에 바뀌었다. 밤새 하루 상한(3회)을 다 쓴 기기가
 * 오전 9시에 카운터가 풀려 오전에 또 3회 재시작했다.
 */
function getDayKey(time: number) {
  return formatLocalDate(new Date(time));
}

/**
 * 영상 반복 실패로 앱을 자동 재시작한 기록을 읽는다.
 *
 * 자동 재시작은 JS 컨텍스트를 초기화하므로 메모리에만 두면 쿨다운과 횟수가
 * 사라진다. 그러면 원인이 계속 남아 있는 기기가 종일 재시작을 반복할 수 있다.
 * 날짜가 바뀌었으면 횟수는 0으로 본다.
 */
export async function getVideoAutoReloadState(): Promise<VideoAutoReloadState> {
  const empty: VideoAutoReloadState = {
    at: 0,
    count: 0,
    day: getDayKey(Date.now()),
  };

  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEYS.VIDEO_AUTO_RELOAD_AT);

    if (!raw) return empty;

    // 예전 버전은 시각만 문자열로 저장했다. 그 형식도 읽을 수 있게 둔다.
    if (!raw.startsWith("{")) {
      const parsed = Number(raw);

      return Number.isFinite(parsed) && parsed > 0
        ? { at: parsed, count: 0, day: getDayKey(parsed) }
        : empty;
    }

    const parsed = JSON.parse(raw) as Partial<VideoAutoReloadState>;
    const at = Number(parsed?.at);
    const count = Number(parsed?.count);
    const day = typeof parsed?.day === "string" ? parsed.day : "";
    const today = getDayKey(Date.now());

    return {
      at: Number.isFinite(at) && at > 0 ? at : 0,
      count: day === today && Number.isFinite(count) && count > 0 ? count : 0,
      day: today,
    };
  } catch (error) {
    console.log("[STORAGE] read video auto reload state failed:", error);
    return empty;
  }
}

/**
 * 자동 재시작 이력을 디스크에 남깁니다.
 *
 * **성공 여부를 돌려줍니다.** 예전에는 실패를 삼키고 끝냈는데, 저장이
 * 안 된 채 재시작하면 재시작 후 쿨다운(10분)과 하루 상한(3회)이 **둘 다
 * 0 으로 초기화**됩니다. 저장 공간이 차거나 AsyncStorage 가 손상된 기기에서
 * 무한 재시작 루프가 되고, 화면은 계속 부팅 중입니다. 부르는 쪽에서 이 값을
 * 보고 재시작 여부를 정해야 합니다.
 */
export async function saveVideoAutoReloadState(
  time: number,
  count: number,
): Promise<boolean> {
  try {
    await AsyncStorage.setItem(
      STORAGE_KEYS.VIDEO_AUTO_RELOAD_AT,
      JSON.stringify({
        at: time,
        count,
        day: getDayKey(time),
      }),
    );

    return true;
  } catch (error) {
    console.log("[STORAGE] save video auto reload state failed:", error);
    return false;
  }
}

/**
 * 편성표 캐시.
 *
 * 앱은 Firestore 를 직접 구독하지만, 부팅 직후나 네트워크가 끊긴 동안에도
 * 편성 판정이 돌아가야 한다. 마지막으로 받은 편성표를 디스크에 남긴다.
 */
export async function getCachedTimeSchedule(): Promise<any | null> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEYS.TIME_SCHEDULE);
    return raw ? JSON.parse(raw) : null;
  } catch (error) {
    console.log("[STORAGE] read time schedule failed:", error);
    return null;
  }
}

export async function saveCachedTimeSchedule(doc: unknown) {
  try {
    await AsyncStorage.setItem(STORAGE_KEYS.TIME_SCHEDULE, JSON.stringify(doc));
  } catch (error) {
    console.log("[STORAGE] save time schedule failed:", error);
  }
}
