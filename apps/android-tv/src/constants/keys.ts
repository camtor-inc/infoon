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
  // 마지막으로 받은 편성표. 네트워크가 끊겨도 시간대 전환이 계속 돌아가려면
  // 편성표를 통째로 들고 있어야 한다.
  TIME_SCHEDULE: "player_time_schedule",
} as const;