# player (`info-on.cloud`)

**이 앱의 실질적인 내용은 `next.config.ts` 의 rewrite 한 줄입니다.**

```ts
source:      '/api-proxy/:path*',
destination: 'https://web-production-c89f5.up.railway.app/:path*',
```

## 지우면 안 됩니다

원래는 셋탑박스가 WebView 로 열던 플레이어 페이지였습니다. 안드로이드를
네이티브로 가면서 **페이지는 안 쓰고 프록시만 남았습니다.**
`app/player/` 아래 페이지들은 지금 아무도 열지 않습니다.

그런데 **셋탑박스 전부의 API 트래픽이 이 Vercel 프로젝트 하나를
지나갑니다.**

```
기기 1순위  info-on.cloud/api-proxy  → (여기) → camtor-server
기기 2순위  api.onldo.life/api       → EC2 nginx → camtor-server
```

두 주소 모두 **앱 바이너리에 박혀 있어서** 우리가 못 바꿉니다
(`apps/android-tv/src/constants/api.ts`, `infoon-tizen/src/api/client.ts`).
바꾸려면 앱을 다시 빌드해 배포해야 하고, 타이젠은 인증서 그룹별
재서명까지 필요합니다.

이게 죽으면 S3 와 DB 가 멀쩡한 채로 **전 기기가 동시에 콘텐츠를 못
받습니다.** 화면은 계속 나오는데 아무것도 안 바뀌는, 밖에서 제일
알아채기 어려운 모양이 됩니다. 2순위를 둔 이유가 그것입니다.

## 경로에 `/api` 가 없습니다

```
Rails          /api/digital_board/...   (Grape 의 prefix :api)
camtor-server      /digital_board/...
```

2026-11-30 전환으로 백엔드가 camtor-server 가 되면서 접두사가 바뀌었습니다.
앱은 `/api-proxy/digital_board/devices` 를 부르므로 `:path*` 에
`digital_board/devices` 가 들어옵니다.

## 배포

`main` 에 푸시하면 Vercel 이 배포합니다. **모노레포라 Root Directory
(`apps/player`) 안이 바뀌어야** 빌드가 돕니다.

2026-12-01 에 Vercel 의 GitHub 연결이 끊겨 있는 것을 발견했습니다 —
6월 16일 이후 배포가 0건이었습니다. 저장소 연결을 다시 맺어 복구했습니다.
**배포가 안 되는 것 같으면 Vercel → Settings → Git 을 먼저 보십시오.**

## 되돌리기

Vercel 의 **Instant Rollback**. 되돌려도 기기는 멀쩡합니다 — 2순위
경로(EC2 nginx)가 같은 camtor-server 로 가므로 데이터가 같습니다.
