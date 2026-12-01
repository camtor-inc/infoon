import type { NextConfig } from "next";

/*
 * 이 앱은 사실상 아래 rewrite 한 줄이 전부입니다. WebView 시절의 잔재인데,
 * 지금은 셋탑박스 전부의 API 트래픽이 여기를 지나갑니다.
 *
 * 2026-12-01: 저장소를 camtor-inc 로 이전하면서 Vercel 의 GitHub App
 * 연결이 끊겨 있었습니다(6월 이후 배포 0건). 다시 연결했습니다.
 * 모노레포라 `apps/player` 안이 바뀔 때만 빌드가 돕니다 — 빈 커밋으로는
 * 배포가 안 깨어납니다.
 */

const nextConfig: NextConfig = {

  /*
   * 셋탑박스 전부의 API 트래픽이 이 한 줄을 지나갑니다.
   * 자세한 사정은 apps/android-tv/src/constants/api.ts 에 적어 뒀습니다.
   *
   * 2026-12-01: Rails 에서 camtor-server 로 바꿉니다.
   *
   * **`/api` 가 빠지는 것에 주의.** Rails 는 Grape 의 `prefix :api` 때문에
   * `/api/digital_board/...` 였지만 camtor-server 는 `/digital_board/...`
   * 입니다. 앱은 `/api-proxy/digital_board/devices` 를 부르므로
   * `:path*` 에 `digital_board/devices` 가 들어옵니다.
   *
   * 이게 틀려도 기기는 안 멈춥니다 — 2순위로 `api.onldo.life` 를 직접
   * 부르고, 그쪽 nginx 가 다시 camtor-server 로 넘겨줍니다. 느려질 뿐
   * 데이터는 같습니다.
   */
  async rewrites() {
    return [
      {
        source: '/api-proxy/:path*',
        destination: 'https://web-production-c89f5.up.railway.app/:path*',
      },
    ];
  },
};

export default nextConfig;
