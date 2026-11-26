import { fetchJson } from "./apiClient";

export type RegisterDevicePayload = {
  modelId: string;
  modelName: string;
  orientation: string;
  userId: number;
  organization: string;
  organization_type: string;
};

export function registerDevice(token: string, payload: RegisterDevicePayload) {
  return fetchJson("/digital_board/devices/register", token, {
    method: "POST",
    body: JSON.stringify({
      model_id: payload.modelId,
      device_model_name: payload.modelName,
      orientation: payload.orientation,
      user_id: payload.userId,
      organization: payload.organization,
      organization_type: payload.organization_type,
    }),
  });
}

/**
 * 측정한 화면 방향을 서버에 올린다.
 *
 * 등록할 때 보내는 orientation 은 `"default"` 다(위 registerDevice). 설치
 * 시점에는 박스가 어느 방향으로 걸릴지 앱이 알 수 없어서 그렇게 넣었다.
 * 그 값이 DB 에 그대로 남아 **운영 99대 중 96대가 "default"** 다. 그래서
 * 서버는 어느 게시판이 세로인지 모르고, 기본 플레이리스트(가로/세로)를
 * 사람이 기억해서 배정하고 있다.
 *
 * 앱은 화면 크기로 방향을 안다. 아는 쪽이 알려주는 게 맞다.
 */
export function reportDeviceOrientation(
  token: string,
  deviceId: string,
  orientation: "landscape" | "portrait",
) {
  return fetchJson(`/digital_board/devices/${deviceId}`, token, {
    method: "PATCH",
    body: JSON.stringify({ orientation }),
  });
}

export function fetchDevices(token: string) {
  return fetchJson("/digital_board/devices", token);
}

export function getDeviceIdFromRegisterResponse(res: any) {
  if (res?.data?.data?.id) {
    return String(res.data.data.id);
  }

  if (res?.data?.id) {
    return String(res.data.id);
  }

  if (res?.data?.device?.id) {
    return String(res.data.device.id);
  }

  if (res?.device?.id) {
    return String(res.device.id);
  }

  if (res?.id) {
    return String(res.id);
  }

  return "";
}