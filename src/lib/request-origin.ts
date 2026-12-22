/**
 * Откуда пришло денежное или удаляющее действие — для журнала (аудит 30.09, SEC-02).
 *
 * Возвраты, «оплачено» и списание долгов СТО, удаление СТО и тары, слияние
 * каталога раньше пускал и служебный ключ планировщика, а в журнале
 * оставалось безликое «system». Теперь пускает только вход сотрудника, и
 * рядом с ним в details пишется адрес и браузер: при общем PIN менеджеров это
 * единственный способ понять, с какой стойки или телефона нажали.
 *
 * x-real-ip ставит сама платформа Vercel (клиент подделать его не может);
 * x-forwarded-for — запасной, первый адрес в цепочке. Строки обрезаны: журнал
 * — не место для заголовков целиком.
 */
export type RequestOrigin = { ip: string; userAgent: string };

export function requestOrigin(request: Request): RequestOrigin {
  const header = (name: string) => {
    try { return request.headers.get(name) ?? ""; } catch { return ""; }
  };
  const ip = header("x-real-ip").trim() || header("x-forwarded-for").split(",")[0]?.trim() || "";
  return { ip: ip.slice(0, 64), userAgent: header("user-agent").trim().slice(0, 200) };
}
