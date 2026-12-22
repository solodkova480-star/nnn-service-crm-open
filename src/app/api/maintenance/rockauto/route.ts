import { isCronRequest } from "@/lib/cron-auth";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Жив ли каталог RockAuto с этого сервера: страница каталога напрямую с адреса
 * Vercel и через прокси (если он настроен) — статус, капча, разобрались ли
 * моторы. Только чтение; CRON_SECRET или вход владельца.
 *
 * RockAuto капчит адреса дата-центров, поэтому подбор умеет ходить через
 * прокси ROCKAUTO_PROXY_URL. Этот маршрут показывает, нужен ли прокси вообще
 * и работает ли настроенный — без запуска подбора на живой машине.
 */
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const SAMPLE = "/en/catalog/toyota,2015,camry";

async function probe(url: string) {
  const started = Date.now();
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "text/html", "Accept-Language": "en-US,en;q=0.8" },
      signal: AbortSignal.timeout(15_000), cache: "no-store", redirect: "follow",
    });
    const text = await response.text();
    const captcha = response.url.includes("/captcha/") || /id="captcha|Verify you are a human/i.test(text);
    const engines = (text.match(/catalog\/toyota,2015,camry,[^",]+,\d{5,9}/g) ?? []).length;
    return { status: response.status, ms: Date.now() - started, bytes: text.length, captcha, engines, ok: response.ok && !captcha && engines > 0 };
  } catch (error) {
    return { status: 0, ms: Date.now() - started, bytes: 0, captcha: false, engines: 0, ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function GET(request: Request) {
  if (!isCronRequest(request) && !isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const direct = await probe(`https://www.rockauto.com${SAMPLE}`);
  const proxyUrl = process.env.ROCKAUTO_PROXY_URL?.trim();
  const proxy = proxyUrl
    ? await probe(`${proxyUrl}?key=${encodeURIComponent(process.env.ROCKAUTO_PROXY_KEY ?? "")}&url=${encodeURIComponent(`https://www.rockauto.com${SAMPLE}`)}`)
    : null;
  return Response.json({
    region: process.env.VERCEL_REGION ?? "local",
    proxyConfigured: Boolean(proxyUrl),
    // Адрес прокси не показываем целиком: хватит хоста, чтобы понять, какой туннель стоит.
    proxyHost: proxyUrl ? new URL(proxyUrl).host : null,
    direct, proxy,
  }, { headers: { "Cache-Control": "no-store" } });
}
