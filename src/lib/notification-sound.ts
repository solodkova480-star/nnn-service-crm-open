/**
 * Короткий звуковой сигнал для менеджера: заказ создан, задание ушло механику.
 *
 * Звук синтезируется в браузере, а не берётся файлом — не нужно тянуть медиа,
 * и сигнал одинаково звучит на любом устройстве на точке. Настройка хранится
 * в самом браузере: у каждого рабочего места своя.
 */

const STORAGE_KEY = "nnn-sound-enabled";

export function soundEnabled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

export function setSoundEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, enabled ? "on" : "off");
  } catch {
    // Приватный режим или запрет на хранение — звук просто останется по умолчанию.
  }
}

type Tone = { frequency: number; startAt: number; duration: number };

function play(tones: Tone[], volume: number): void {
  if (typeof window === "undefined" || !soundEnabled()) return;
  const AudioContextClass = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioContextClass) return;
  try {
    const context = new AudioContextClass();
    const master = context.createGain();
    master.gain.value = volume;
    master.connect(context.destination);
    for (const tone of tones) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = "sine";
      oscillator.frequency.value = tone.frequency;
      // Мягкая атака и затухание: щелчков на дешёвых колонках не будет.
      const start = context.currentTime + tone.startAt;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(1, start + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + tone.duration);
      oscillator.connect(gain);
      gain.connect(master);
      oscillator.start(start);
      oscillator.stop(start + tone.duration + 0.02);
    }
    // Контекст закрывается сам, когда сигнал отзвучал.
    window.setTimeout(() => void context.close().catch(() => undefined), 1200);
  } catch {
    // Автовоспроизведение заблокировано до первого клика — не мешаем работе.
  }
}

/** Заказ принят: две ноты вверх, короткое «готово». */
export function playOrderCreated(): void {
  play([
    { frequency: 660, startAt: 0, duration: 0.14 },
    { frequency: 880, startAt: 0.13, duration: 0.22 },
  ], 0.18);
}

/** Что-то пошло не так: одна низкая нота. */
export function playError(): void {
  play([{ frequency: 220, startAt: 0, duration: 0.3 }], 0.16);
}
