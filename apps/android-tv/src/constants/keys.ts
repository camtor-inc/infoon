export const STORAGE_KEYS = {
  TOKEN: "player_token",
  DEVICE_ID: "player_device_id",
  EMAIL: "player_email",
  PASSWORD: "player_password",
  USER: "player_user",
  ORIENTATION: "player_orientation",
  // 영상 반복 실패로 앱을 자동 재시작한 마지막 시각(ms). 재시작하면 JS 컨텍스트가
  // 초기화되므로, 쿨다운이 재시작을 넘어서도 유지되도록 디스크에 남긴다.
  VIDEO_AUTO_RELOAD_AT: "player_video_auto_reload_at",
} as const;