// Соответствие «вывод Arduino → порт, бит, таймер» — из pins_arduino.h ядра ArduinoCore-avr.
// node firmware/pinmap.mjs <путь к ArduinoCore-avr>  →  src/mcu/pinmap.ts
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
const core = process.argv[2];
const arr = (src, name) => {
  const m = src.match(new RegExp(`${name}\\[\\]\\s*=\\s*\\{([\\s\\S]*?)\\};`));
  if (!m) throw new Error(name);
  return m[1].replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "").split(",").map((s) => s.trim()).filter(Boolean);
};
// Через препроцессор avr-gcc с нужным -mmcu: в standard есть ветки #if для ATmega8
const table = (variant, mcu) => {
  const src = execFileSync("avr-gcc", ["-E", "-P", "-x", "c", `-mmcu=${mcu}`, "-DARDUINO_MAIN", "-DPA=PA", "-DPB=PB", "-DPC=PC", "-DPD=PD", "-DPE=PE", "-DPF=PF", "-DPG=PG", "-DPH=PH", "-DPJ=PJ", "-DPK=PK", "-DPL=PL", "-include", "avr/pgmspace.h", `${core}/variants/${variant}/pins_arduino.h`], { encoding: "utf8" });
  const port = arr(src, "digital_pin_to_port_PGM").map((p) => p.replace(/^P/, ""));
  const bit = arr(src, "digital_pin_to_bit_mask_PGM").map((b) => +b.match(/1\s*<<\s*\(?\s*(\d+)/)[1]);
  const timer = arr(src, "digital_pin_to_timer_PGM").map((t) => (t === "NOT_ON_TIMER" ? "" : t.replace(/^TIMER/, "")));
  const a0 = variant === "mega" ? 54 : 14;
  return port.map((p, i) => ({ port: p, bit: bit[i], timer: timer[i], ...(i >= a0 ? { adc: i - a0 } : {}) }));
};
const out = `// Создано firmware/pinmap.mjs из variants/*/pins_arduino.h ядра ArduinoCore-avr. Не править руками.
/** Вывод Arduino с номером i: порт, бит, таймер ШИМ («0A», «3C»…; пусто — без ШИМ), канал АЦП. */
export interface ArduinoPinMap { port: string; bit: number; timer: string; adc?: number }
export const PINS_STANDARD: ArduinoPinMap[] = ${JSON.stringify(table("standard", "atmega328p"))};
export const PINS_MEGA: ArduinoPinMap[] = ${JSON.stringify(table("mega", "atmega2560"))};
`;
writeFileSync(new URL("../src/mcu/pinmap.ts", import.meta.url), out);
