import type { ReactNode } from "react";

type IntakeSectionProps = {
  title: string;
  /** Короткая подсказка справа от заголовка: «тап — включить / выключить». */
  note?: ReactNode;
  /** Якорь секции; из него же строится id заголовка для aria-labelledby. */
  id?: string;
  className?: string;
  children: ReactNode;
};

/**
 * Белая карточка-секция экрана приёмки: «Что делаем», «Масло двигателя»,
 * «Фильтры». Одна обёртка, чтобы отступы и заголовки были одинаковыми.
 */
export function IntakeSection({ title, note, id, className, children }: IntakeSectionProps) {
  const headingId = id ? `${id}-title` : undefined;
  return (
    <section id={id} className={["ik-section", className ?? ""].filter(Boolean).join(" ")} aria-labelledby={headingId}>
      <div className="ik-section-head">
        <h2 id={headingId}>{title}</h2>
        {note && <span>{note}</span>}
      </div>
      {children}
    </section>
  );
}
