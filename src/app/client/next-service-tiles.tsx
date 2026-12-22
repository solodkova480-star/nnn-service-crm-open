"use client";

import { Cog, Droplets } from "lucide-react";
import { formatDateTime, formatKm } from "@/lib/client-web";

/**
 * Две главные цифры кабинета: когда менять масло в двигателе и когда — в
 * коробке. Интервалы у них разные (5 000 км против 20 000), поэтому сроки
 * считаются по последней работе каждой системы отдельно — в
 * `src/lib/mobile-vehicles.server.ts`, здесь только показ.
 *
 * Компонент общий для гаража и карточки автомобиля: цифры одни и те же, и
 * расходиться им нельзя — клиент сравнивает экраны между собой.
 */
export type SystemStatus = {
  system: "engine" | "transmission";
  label: string;
  serviced: boolean;
  lastDate: string | null;
  lastMileageKm: number | null;
  productName: string;
  viscosity: string;
  volumeMl: number;
  mechanicName: string;
  blankId: string | null;
  nextKm: number;
  remainingKm: number;
  estimatedDate: string | null;
  overdue: boolean;
};

const SYSTEM_ICON = { engine: Droplets, transmission: Cog } as const;

export function NextServiceTiles({ systems }: { systems: SystemStatus[] }) {
  if (!systems?.length) return null;
  return <div className="sc-next">
    {systems.map((system) => {
      const Icon = SYSTEM_ICON[system.system] ?? Droplets;
      return <article className={`sc-tile${system.overdue ? " due" : system.serviced ? "" : " idle"}`} key={system.system}>
        <span className="sc-tile-label"><Icon size={14} /> {system.label}</span>
        {!system.serviced ? <>
          <p className="sc-tile-value">У нас не меняли</p>
          <small>Заменим — и здесь появится точный срок.</small>
        </> : system.overdue ? <>
          <p className="sc-tile-value">Пора менять</p>
          <small>Плановые {formatKm(system.nextKm)} уже подошли.</small>
        </> : <>
          <p className="sc-tile-value">через {formatKm(Math.max(0, Math.round(system.remainingKm)))}</p>
          <small>
            при {formatKm(system.nextKm)} на одометре
            {system.estimatedDate ? <><br />примерно {formatDateTime(system.estimatedDate)}</> : null}
          </small>
        </>}
      </article>;
    })}
  </div>;
}
