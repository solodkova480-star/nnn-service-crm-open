import { Wind } from "lucide-react";

export type Aspiration = {
  aspiration: "turbocharged" | "naturally_aspirated" | "unknown";
  confidence: "high" | "medium" | "low";
  reason: string;
};

export const aspirationText: Record<Aspiration["aspiration"], string> = {
  turbocharged: "Турбированный",
  naturally_aspirated: "Атмосферный",
  unknown: "Не определён",
};

export function AspirationBadge({ aspiration }: { aspiration?: Aspiration }) {
  if (!aspiration) return null;
  return (
    <span title={aspiration.reason}>
      Впуск
      <strong>
        <Wind size={14} /> {aspirationText[aspiration.aspiration]}
        {aspiration.aspiration !== "unknown" && aspiration.confidence !== "high" ? " (предположительно)" : ""}
      </strong>
    </span>
  );
}
