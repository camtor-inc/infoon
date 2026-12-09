import NetInfo from "@react-native-community/netinfo";
import Constants from "expo-constants";
import * as Updates from "expo-updates";
import { Platform } from "react-native";

import { getActiveApiBase } from "./apiClient";

/**
 * 로그마다 붙이는 "그때 기기 사정" — 12/09.
 *
 * 로그를 우리 서버로 모으면서 **장애 진단 정보**를 같이 남기기로 했습니다.
 * 한 줄만 봐도 "어느 판에서, 망이 어땠고, 켜진 지 얼마 됐고, 무엇을 틀던
 * 중이었는지" 가 보이게 합니다. 서버 쪽에서는 `payload.ctx` 로 저장됩니다.
 *
 * OTA 로만 바뀌는 앱이라 **새 네이티브 모듈은 못 씁니다.** 저장공간·메모리는
 * 기기에 있는 모듈로는 읽을 수 없어 넣지 않았습니다(다음 설치본 빌드 때).
 *
 * 값은 전부 메모리에서 바로 꺼냅니다. 로그 한 줄마다 비동기 호출을 하면
 * 로그가 몰릴 때 그만큼 느려집니다.
 */

const startedAt = Date.now();

type NetSnapshot = {
  type: string | null;
  ok: boolean | null;
  strength: number | null;
};

let net: NetSnapshot = { type: null, ok: null, strength: null };
let watching = false;

let player: { status?: string | null; items?: number | null } = {};

function watchNetwork() {
  if (watching) return;
  watching = true;
  try {
    NetInfo.addEventListener((s) => {
      net = {
        type: s.type ?? null,
        ok: s.isInternetReachable ?? s.isConnected ?? null,
        // 와이파이 세기(0~100). 안드로이드에서 권한 없이 나옵니다.
        strength:
          typeof (s.details as any)?.strength === "number"
            ? (s.details as any).strength
            : null,
      };
    });
  } catch {
    /* 망 정보가 없어도 로그는 보낸다 */
  }
}

/** PlayerScreen 이 상태가 바뀔 때 알려 줍니다. */
export function setLogContext(next: { status?: string | null; items?: number | null }) {
  player = { ...player, ...next };
}

export type LogContext = {
  /** 돌리고 있는 OTA 앞 8자리. 설치본 그대로면 "embedded" */
  build: string | null;
  /** 설치본(apk) 버전 */
  app: string | null;
  /** 안드로이드 API 레벨 */
  api: number | string | null;
  /** 앱이 뜬 뒤 지난 초 */
  upSec: number;
  net: string | null;
  netOk: boolean | null;
  wifi: number | null;
  /** 지금 쓰는 API 주소. 1 = info-on.cloud, 2 = api.onldo.life(우회로) */
  base: 1 | 2;
  player: string | null;
  items: number | null;
};

export function getLogContext(): LogContext {
  watchNetwork();

  let build: string | null = null;
  try {
    build = Updates.updateId
      ? String(Updates.updateId).slice(0, 8)
      : Updates.isEmbeddedLaunch
        ? "embedded"
        : null;
  } catch {
    build = null;
  }

  let base: 1 | 2 = 1;
  try {
    base = getActiveApiBase().includes("info-on.cloud") ? 1 : 2;
  } catch {
    base = 1;
  }

  return {
    build,
    app: Constants.nativeAppVersion ?? null,
    api: Platform.Version ?? null,
    upSec: Math.round((Date.now() - startedAt) / 1000),
    net: net.type,
    netOk: net.ok,
    wifi: net.strength,
    base,
    player: player.status ?? null,
    items: player.items ?? null,
  };
}
