/**
 * Экран приёмки — презентационные кусочки. Данных и запросов здесь нет:
 * всё приходит пропсами со стойки (src/app/manager/page.tsx). Стили — в
 * src/app/intake.css, классы с префиксом ik-.
 */
export { FilterPhoto } from "./filter-photo";
export { FilterPhotoCard, type FilterAlternative } from "./filter-photo-card";
export { IntakeSection } from "./intake-section";
export { IntakeTotalsBar } from "./intake-totals-bar";
export { JobChips, type JobChipItem } from "./job-chips";
export { LitresInput, type LitresPreset } from "./litres-input";
export { OilChoiceList, type OilChoiceItem, type OilChoiceProduct } from "./oil-choice-list";
export { RavenolCardPanel } from "./ravenol-card-panel";
export { SegmentedChoice, type SegmentedOption } from "./segmented-choice";
export * from "./intake-format";
