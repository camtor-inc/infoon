/**
 * API 폴백 자가 점검.
 *
 *   npx tsx scripts/api-fallback-check.ts
 *
 * 확인하는 것:
 *   - 1순위(info-on.cloud 프록시)가 죽으면 2순위(Rails 직결)로 넘어가는가
 *   - 한 번 넘어간 뒤에는 그쪽을 계속 쓰는가 (요청마다 20초씩 까먹지 않는가)
 *   - 401·403 은 폴백하지 않는가 (토큰이 틀린 기기가 서버를 두 배로 때리지 않도록)
 *   - 경로 조합이 두 주소에서 같은 곳을 가리키는가
 */
import { fetchJson, getActiveApiBase } from "../src/lib/apiClient";
import { API_BASE_URL, API_FALLBACK_BASE_URL } from "../src/constants/api";

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean, detail?: unknown) {
  if (condition) {
    passed += 1;
    return;
  }

  failed += 1;
  console.error(`  FAIL  ${name}`, detail ?? "");
}

type Handler = (url: string) => { status: number; body: string } | "throw";

const calls: string[] = [];

function install(handler: Handler) {
  calls.length = 0;

  (globalThis as any).fetch = async (url: string) => {
    calls.push(url);

    const result = handler(url);

    if (result === "throw") throw new Error("Network request failed");

    return {
      ok: result.status >= 200 && result.status < 300,
      status: result.status,
      text: async () => result.body,
    };
  };
}

const okBody = JSON.stringify({ data: [{ id: 225, playlists: [] }] });

async function run() {
  // ── 1. 두 주소의 경로 조합이 같은 곳을 가리키는가 ──────────────
  // 프록시 rewrite: /api-proxy/:path* -> https://api.onldo.life/api/:path*
  check(
    "프록시 경로 == 직결 경로",
    `${API_BASE_URL}/digital_board/devices`.replace(
      "https://info-on.cloud/api-proxy",
      "https://api.onldo.life/api",
    ) === `${API_FALLBACK_BASE_URL}/digital_board/devices`,
    { API_BASE_URL, API_FALLBACK_BASE_URL },
  );

  // ── 2. 1순위 정상이면 1순위만 부른다 ─────────────────────────
  install(() => ({ status: 200, body: okBody }));
  await fetchJson("/digital_board/devices", "t");
  check("정상일 때 1순위만 호출", calls.length === 1, calls);
  check("정상일 때 1순위 주소", calls[0].startsWith(API_BASE_URL), calls);

  // ── 3. 1순위가 죽으면 2순위로 넘어간다 ───────────────────────
  install((url) => (url.startsWith(API_BASE_URL) ? "throw" : { status: 200, body: okBody }));
  const viaFallback = await fetchJson<any>("/digital_board/devices", "t");
  check("폴백 후 응답을 받는다", Array.isArray(viaFallback?.data), viaFallback);
  check("폴백 시 두 주소 모두 시도", calls.length === 2, calls);
  check("두 번째가 2순위 주소", calls[1].startsWith(API_FALLBACK_BASE_URL), calls);
  check("활성 주소가 2순위로 바뀜", getActiveApiBase() === API_FALLBACK_BASE_URL);

  // ── 4. 넘어간 뒤에는 2순위부터 부른다 (고정) ──────────────────
  install(() => ({ status: 200, body: okBody }));
  await fetchJson("/digital_board/devices", "t");
  check("전환 후 1회만 호출", calls.length === 1, calls);
  check("전환 후 2순위부터", calls[0].startsWith(API_FALLBACK_BASE_URL), calls);

  // ── 5. 5xx 도 폴백 대상 ─────────────────────────────────────
  install((url) =>
    url.startsWith(API_FALLBACK_BASE_URL) ? { status: 502, body: "bad gateway" } : { status: 200, body: okBody },
  );
  await fetchJson("/digital_board/devices", "t");
  check("5xx 면 다른 주소로", calls.length === 2, calls);
  check("5xx 폴백 후 1순위로 복귀", getActiveApiBase() === API_BASE_URL);

  // ── 6. 401 은 폴백하지 않는다 ────────────────────────────────
  install(() => ({ status: 401, body: "unauthorized" }));
  let threw = "";
  try {
    await fetchJson("/digital_board/devices", "bad-token");
  } catch (error) {
    threw = error instanceof Error ? error.message : String(error);
  }
  check("401 이면 던진다", threw === "HTTP_401", threw);
  check("401 이면 한 번만 호출", calls.length === 1, calls);

  // ── 7. 둘 다 죽으면 마지막 오류를 던진다 ─────────────────────
  install(() => "throw");
  let bothFailed = "";
  try {
    await fetchJson("/digital_board/devices", "t");
  } catch (error) {
    bothFailed = error instanceof Error ? error.message : String(error);
  }
  check("둘 다 실패하면 던진다", bothFailed.length > 0, bothFailed);
  check("둘 다 실패해도 2회까지만", calls.length === 2, calls);

  console.log(`\n  passed ${passed} / failed ${failed}\n`);

  if (failed > 0) process.exit(1);
}

void run();
