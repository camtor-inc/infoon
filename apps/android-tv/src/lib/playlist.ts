type AnyObject = Record<string, any>;

export type NativeContentItem = {
  url: string;
  type: "image" | "video";
  duration?: number;
  title?: string;
  [key: string]: unknown;
};

function getDevicesArray(res: AnyObject): AnyObject[] {
  if (Array.isArray(res?.data)) return res.data;
  if (Array.isArray(res?.devices)) return res.devices;
  if (Array.isArray(res?.data?.data)) return res.data.data;
  return [];
}

function getContentUrl(content: AnyObject): string {
  if (!content) return "";

  if (content.file_url) return String(content.file_url);
  if (content.url) return String(content.url);
  if (content.path) return String(content.path);
  if (content.file?.url) return String(content.file.url);

  if (content.file?.data?.attributes?.url) {
    return String(content.file.data.attributes.url);
  }

  if (content.attributes?.file?.data?.attributes?.url) {
    return String(content.attributes.file.data.attributes.url);
  }

  return "";
}

function getContentType(content: AnyObject, url: string): "image" | "video" {
  const rawType = String(
    content?.type || content?.content_type || content?.mime || "",
  ).toLowerCase();

  const lowerUrl = String(url || "").toLowerCase();

  if (rawType.includes("video") || rawType === "movie") return "video";
  if (rawType.includes("image")) return "image";

  if (
    lowerUrl.includes(".mp4") ||
    lowerUrl.includes(".mov") ||
    lowerUrl.includes(".webm") ||
    lowerUrl.includes(".m4v")
  ) {
    return "video";
  }

  return "image";
}

/**
 * 플레이리스트 id 를 숫자로. 읽을 수 없으면 NaN.
 *
 * `Number(null)` 은 **0** 이고 `Number.isFinite(0)` 은 true 라, 그냥 Number 로
 * 변환하면 id 가 없는 플레이리스트가 "0번 플레이리스트"로 둔갑한다. 그러면
 * 편성 필터가 그걸 "편성에 없는 것"으로 보고 재생 목록에서 빼버린다.
 */
function parsePlaylistId(value: unknown): number {
  if (value === null || value === undefined || value === "") return NaN;
  return Number(value);
}

/**
 * 플레이리스트 하나와 그 안의 콘텐츠.
 *
 * 편성을 적용하려면 "이 콘텐츠가 어느 플레이리스트에서 왔는가"가 필요한데,
 * extractContentsForDevice 는 전부 평탄화해버려서 그 정보가 사라진다.
 * 평탄화 **전** 단계를 따로 노출한다.
 */
export type PlaylistBucket = {
  playlistId: number;
  contents: NativeContentItem[];
};

/**
 * 기기에 배정된 플레이리스트를 콘텐츠와 함께, 서버가 준 순서 그대로 반환한다.
 *
 * extractContentsForDevice 는 이 함수의 결과를 평탄화한 것과 **정확히 같아야
 * 한다.** 편성을 끈 상태(SCHEDULE_ENABLED=false)와 켠 상태에서 재생 목록이
 * 달라지면 안 되기 때문이다.
 */
export function extractPlaylistBucketsForDevice(
  res: unknown,
  deviceId: string,
): PlaylistBucket[] {
  const devices = getDevicesArray(res as AnyObject);

  const matchedDevice = devices.find(
    (device) => String(device?.id) === String(deviceId),
  );

  if (!matchedDevice || !Array.isArray(matchedDevice.playlists)) {
    return [];
  }

  const buckets: PlaylistBucket[] = [];

  for (const playlist of matchedDevice.playlists) {
    const playlistDuration = Number(playlist?.duration || 5);
    const playlistContents = Array.isArray(playlist?.contents)
      ? playlist.contents
      : [];

    const contents: NativeContentItem[] = [];

    for (const originalItem of playlistContents) {
      const url = getContentUrl(originalItem);
      const type = getContentType(originalItem, url);

      if (!url) continue;

      contents.push({
        ...originalItem,
        url,
        type,
        duration: Number(originalItem?.duration || playlistDuration || 5),
      });
    }

    buckets.push({
      playlistId: parsePlaylistId(playlist?.id),
      contents,
    });
  }

  return buckets;
}

/**
 * 버킷을 재생 목록으로 평탄화한다.
 *
 * @param allowedPlaylistIds 재생할 플레이리스트 id. `null` 이면 전부 재생한다
 *                           (편성을 끈 상태 = 지금까지의 동작).
 */
export function flattenPlaylistBuckets(
  buckets: PlaylistBucket[],
  allowedPlaylistIds?: number[] | null,
): NativeContentItem[] {
  const allowed = allowedPlaylistIds ? new Set(allowedPlaylistIds.map(Number)) : null;

  const result: NativeContentItem[] = [];

  for (const bucket of buckets) {
    // id 를 못 읽은 플레이리스트는 편성으로 지목할 방법이 아예 없다.
    // 편성이 없는 것과 같이 취급해 계속 재생한다. 편성을 켰다는 이유로
    // 지금 나오던 게 사라지는 일은 없어야 한다.
    const hasUsableId = Number.isFinite(bucket.playlistId);

    if (allowed && hasUsableId && !allowed.has(Number(bucket.playlistId))) {
      continue;
    }

    result.push(...bucket.contents);
  }

  return result;
}

export function extractContentsForDevice(
  res: unknown,
  deviceId: string,
): NativeContentItem[] {
  return flattenPlaylistBuckets(extractPlaylistBucketsForDevice(res, deviceId));
}

/**
 * 기기에 배정된 플레이리스트 id 목록.
 *
 * 편성 판정에는 "무엇이 배정돼 있는가"가 필요한데, extractContentsForDevice 는
 * 콘텐츠를 평탄화해버려서 어느 플레이리스트에서 왔는지가 사라집니다.
 * 기존 함수는 그대로 두고 따로 뽑습니다.
 */
export function extractDevicePlaylistIds(
  res: unknown,
  deviceId: string,
): number[] {
  const devices = getDevicesArray(res as AnyObject);

  const matchedDevice = devices.find(
    (device) => String(device?.id) === String(deviceId),
  );

  if (!matchedDevice || !Array.isArray(matchedDevice.playlists)) {
    return [];
  }

  return matchedDevice.playlists
    .map((playlist: AnyObject) => parsePlaylistId(playlist?.id))
    .filter((id: number) => Number.isFinite(id));
}
