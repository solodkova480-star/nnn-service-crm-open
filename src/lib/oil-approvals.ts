import verifiedApprovals from "../data/oil-approvals-verified.json" with { type: "json" };

/**
 * Допуски, сверенные с документами производителей.
 *
 * Строки допусков в каталоге приехали из прайсов поставщика, а те берут их
 * откуда придётся. Проверка по техлистам показала, что часть обещаний чужая:
 * у Torsynth 5W-40 в каталоге стояли VW 502.00 и MB 229.3, которых у масла
 * нет, а у Syntholight 03 — VW 504.00/507.00, которые производитель даёт как
 * рекомендацию, а не как одобрение.
 *
 * Это не косметика. Подбор считает масло подходящим, когда его допуски
 * покрывают требование машины (`oil-catalog-match.ts`), и лишняя строка
 * означает, что механику покажут «допуск совпал» там, где он не совпал.
 * Поэтому проверенные данные перекрывают прайсовые, а у позиций, которых
 * производитель не признаёт, допуски снимаются совсем: масло остаётся в
 * каталоге и его можно залить осознанно, но обещаний система больше не даёт.
 */

export type OilApprovalStatus = "verified" | "corrected" | "unconfirmed";

export type VerifiedOilApproval = {
  name: string;
  status: OilApprovalStatus;
  /** Подтверждённая строка допусков: классы качества и официальные одобрения. Пустая у позиций со статусом unconfirmed. */
  approvals: string;
  /**
   * «Соответствует требованиям / подходит для» из техлиста производителя —
   * без официального одобрения OEM. У брендов без платных одобрений (United,
   * Euro Gulf, CWORKS) это единственное, что есть; подбор показывает такое
   * совпадение как заявление производителя масла, а не как допуск.
   */
  meets?: string;
  /** Чем это масло опасно перепутать — текст для механика, а не для витрины. */
  warning: string;
  sourceUrl: string;
  pdsUrl?: string;
  officialName?: string;
};

export const VERIFIED_OIL_APPROVALS: VerifiedOilApproval[] =
  verifiedApprovals.products as VerifiedOilApproval[];

export const OIL_APPROVALS_CHECKED_ON: string = verifiedApprovals.checkedOn;

const byName = new Map(VERIFIED_OIL_APPROVALS.map(
  (product) => [product.name.trim().toLowerCase(), product]));

export function verifiedApprovalFor(name: string): VerifiedOilApproval | null {
  return byName.get(name.trim().toLowerCase()) ?? null;
}

/**
 * Строка допусков, которую можно показывать и по которой можно подбирать.
 * Для непроверенных масел возвращается прайсовая строка без изменений: молчание
 * проверки — не повод считать данные ложными.
 */
export function approvalsForCatalog(name: string, catalogApprovals: string): string {
  const verified = verifiedApprovalFor(name);
  if (!verified) return catalogApprovals;
  return verified.status === "unconfirmed" ? "" : verified.approvals;
}

/** Что производитель масла заявляет как «соответствует требованиям» — для подбора уровнем ниже допуска. */
export function manufacturerMeetsFor(name: string): string {
  const verified = verifiedApprovalFor(name);
  return verified && verified.status !== "unconfirmed" ? verified.meets ?? "" : "";
}

/** Предупреждение по маслу, если оно есть. */
export function oilApprovalWarning(name: string): VerifiedOilApproval | null {
  const verified = verifiedApprovalFor(name);
  return verified && verified.warning ? verified : null;
}
