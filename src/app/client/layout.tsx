import "../client-cabinet.css";

/**
 * Общий слой кабинета клиента. Нужен ровно затем, чтобы стили сервисной
 * карточки подключались один раз на весь /client, а не импортировались в
 * каждую страницу по отдельности: разметку он не меняет — служебную обёртку
 * с меню сервиса снимает WorkspaceShell выше по дереву.
 */
export default function ClientCabinetLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <>{children}</>;
}
