import "../../client-cabinet.css";
import ClientInvitePage from "../../client/invite/[token]/page";

/**
 * Ссылка-приглашение из WhatsApp: /invite/<секрет> — та же страница, что
 * /client/invite/<секрет>.
 *
 * Отдельный адрес нужен из-за Android-приложения: сборки до 1.4.5 забирают
 * себе все ссылки /client/*, а экрана приглашения в них нет — клиент видел
 * служебное «Unmatched route» вместо кабинета. /invite они не трогают, и
 * ссылка открывается в браузере; 1.4.5 и новее ловят /invite сами. Почему
 * так — подробно в src/lib/client-routes.ts (clientInvitePath). Стили
 * кабинета подключаем здесь же: общий слой /client сюда не распространяется.
 */
export default ClientInvitePage;
