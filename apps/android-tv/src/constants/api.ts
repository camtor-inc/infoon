/**
 * 기기가 부를 API 주소.
 *
 * 1순위는 info-on.cloud 이고, 이건 Vercel 에 올라간 `apps/player` 가
 * `/api-proxy/:path*` → `https://api.onldo.life/api/:path*` 로 넘겨주는
 * **rewrite 한 줄짜리 프록시**다. WebView 시절 잔재인데, 지금은 셋탑박스
 * 전부의 API 트래픽이 이 Vercel 프로젝트 하나를 통과한다.
 *
 * 그래서 이게 죽으면 S3 와 Firestore 는 멀쩡한 채로 **전 기기가 동시에
 * 콘텐츠를 못 받는다.** 화면은 계속 나오는데 아무것도 안 바뀌는, 밖에서
 * 보면 제일 알아채기 어려운 모양이 된다.
 *
 * 2순위로 Rails 를 직접 둔다. 프록시가 사라지거나 한도에 걸려도 기기가
 * 스스로 우회한다. 두 주소는 같은 서버를 가리키므로 응답이 같다.
 */
export const API_BASE_URL = "https://info-on.cloud/api-proxy";
export const API_FALLBACK_BASE_URL = "https://api.onldo.life/api";

export const REQUEST_TIMEOUT = 20000;
