/**
 * Платы Arduino: выводы по порядку (это номера выводов детали), назначение каждого и место на
 * плате для 3D-вида. Цифровые выводы — по номеру Arduino (D0…); порт и бит — из pinmap.ts.
 * Гребёнки Uno и Mega — по расположению ревизии R3 (шаг 2,54 мм, вторая гребёнка цифровых
 * выводов сдвинута на 1,52 мм — известная «неровность» Arduino), размеры плат: Uno 68,6 × 53,3 мм,
 * Mega 101,6 × 53,3 мм, Nano 18 × 45 мм (два ряда по 15 выводов через 15,24 мм, как DIP-30).
 */
import type { McuKind } from "./avr";
import { PINS_MEGA, PINS_STANDARD, type ArduinoPinMap } from "./pinmap";

export type ArduinoBoard = "uno" | "nano" | "mega";

export type BoardPinKind = "io" | "adc" | "gnd" | "5v" | "3v3" | "vin" | "aref" | "reset" | "ioref" | "nc";

export interface BoardPin {
  /** Подпись на плате: «D13», «A0», «GND»… */
  name: string;
  kind: BoardPinKind;
  /** Номер цифрового вывода Arduino (D0…), у io. У SDA и SCL Uno — тот же, что у A4 и A5. */
  d?: number;
  /** Канал АЦП (A6, A7 у Nano — только аналоговые). */
  ch?: number;
  /** Место на плате, мм: x — вдоль длинной стороны, z — поперёк (от ближнего края). */
  x: number;
  z: number;
}

export interface BoardDef {
  name: string;
  mcu: McuKind;
  map: ArduinoPinMap[];
  pins: BoardPin[];
  /** Размер платы, мм. */
  size: [number, number];
  /** Сколько берёт сама плата от 5 В (контроллер, преобразователь USB, светодиод ON), А — примерно. */
  idle: number;
  /** Чем связана с компьютером: преобразователь USB — UART. */
  usb: string;
}

const io = (d: number, x: number, z: number, name = `D${d}`): BoardPin => ({ name, kind: "io", d, x, z });
const P = (name: string, kind: BoardPinKind, x: number, z: number): BoardPin => ({ name, kind, x, z });
const IN = 2.54;

/**
 * Гребёнки R3 (общие у Uno и Mega): питание (8) и аналоговые у ближнего края, цифровые — у
 * дальнего. Координаты — от левого ближнего угла, с разъёмом USB слева.
 */
function r3(extraAnalog: boolean): BoardPin[] {
  const near = 2.54, far = 50.8;
  const power = (x0: number) => [P("NC", "nc", x0, near), P("IOREF", "ioref", x0 + IN, near), P("RESET", "reset", x0 + 2 * IN, near), P("3.3V", "3v3", x0 + 3 * IN, near), P("5V", "5v", x0 + 4 * IN, near), P("GND", "gnd", x0 + 5 * IN, near), P("GND", "gnd", x0 + 6 * IN, near), P("VIN", "vin", x0 + 7 * IN, near)];
  const a0 = (k: number) => (extraAnalog ? 54 : 14) + k;
  const analog = Array.from({ length: extraAnalog ? 8 : 6 }, (_, k) => io(a0(k), 50.8 + k * IN, near, `A${k}`));
  const analog2 = extraAnalog ? Array.from({ length: 8 }, (_, k) => io(a0(8 + k), 73.66 + k * IN, near, `A${8 + k}`)) : [];
  // Дальний край, справа налево: D0…D7, потом D8…D13, GND, AREF, SDA, SCL
  const d07 = Array.from({ length: 8 }, (_, k) => io(k, 63.5 - k * IN, far));
  const x8 = 63.5 - 7 * IN - 1.52 - IN;
  const d813 = Array.from({ length: 6 }, (_, k) => io(8 + k, x8 - k * IN, far));
  const sda = extraAnalog ? 20 : 18, scl = extraAnalog ? 21 : 19;
  const tail = [P("GND", "gnd", x8 - 6 * IN, far), P("AREF", "aref", x8 - 7 * IN, far), io(sda, x8 - 8 * IN, far, "SDA"), io(scl, x8 - 9 * IN, far, "SCL")];
  return [...power(27.94), ...analog, ...analog2, ...d07, ...d813, ...tail];
}

const UNO: BoardDef = {
  name: "Arduino Uno R3",
  mcu: "m328p",
  map: PINS_STANDARD,
  pins: r3(false),
  size: [68.6, 53.3],
  idle: 0.045,
  usb: "ATmega16U2",
};

/** Mega 2560 R3: гребёнки R3 и ещё D14…D21 дальше по дальнему краю, A8…A15 и двухрядная D22…D53 справа. */
const MEGA: BoardDef = {
  name: "Arduino Mega 2560 R3",
  mcu: "m2560",
  map: PINS_MEGA,
  pins: [
    ...r3(true),
    // Связь: TX3 (D14) … SCL (D21), справа от D0
    ...Array.from({ length: 8 }, (_, k) => io(14 + k, 68.58 + k * IN, 50.8)),
    // Двухрядная у правого края: сверху вниз 5V 5V, D22 D23 … D52 D53, GND GND
    P("5V", "5v", 93.98, 50.8), P("5V", "5v", 96.52, 50.8),
    ...Array.from({ length: 32 }, (_, k) => io(22 + k, 93.98 + (k % 2) * IN, 48.26 - Math.floor(k / 2) * IN)),
    P("GND", "gnd", 93.98, 7.62), P("GND", "gnd", 96.52, 7.62),
  ],
  size: [101.6, 53.3],
  idle: 0.07,
  usb: "ATmega16U2",
};

/**
 * Nano: выводы 1…15 — D1/TX, D0/RX, RST, GND, D2…D12; 16…30 — обратно: D13, 3V3, AREF, A0…A7,
 * 5V, RST, GND, VIN (вывод 30 — напротив вывода 1, как у DIP). A6 и A7 — только аналоговые.
 */
const NANO: BoardDef = {
  name: "Arduino Nano",
  mcu: "m328p",
  map: PINS_STANDARD,
  pins: [
    io(1, 0, 0, "D1/TX"), io(0, IN, 0, "D0/RX"), P("RST", "reset", 2 * IN, 0), P("GND", "gnd", 3 * IN, 0),
    ...Array.from({ length: 11 }, (_, k) => io(2 + k, (4 + k) * IN, 0)),
    io(13, 14 * IN, 6 * IN), P("3V3", "3v3", 13 * IN, 6 * IN), P("AREF", "aref", 12 * IN, 6 * IN),
    ...Array.from({ length: 6 }, (_, k) => io(14 + k, (11 - k) * IN, 6 * IN, `A${k}`)),
    { name: "A6", kind: "adc", ch: 6, x: 5 * IN, z: 6 * IN }, { name: "A7", kind: "adc", ch: 7, x: 4 * IN, z: 6 * IN },
    P("5V", "5v", 3 * IN, 6 * IN), P("RST", "reset", 2 * IN, 6 * IN), P("GND", "gnd", IN, 6 * IN), P("VIN", "vin", 0, 6 * IN),
  ],
  size: [45, 18],
  idle: 0.02,
  usb: "FT232RL или CH340",
};

export const BOARDS: Record<ArduinoBoard, BoardDef> = { uno: UNO, nano: NANO, mega: MEGA };

/** Цифровой вывод платы: его порт и бит у контроллера. */
export function portOf(b: BoardDef, d: number): ArduinoPinMap {
  return b.map[d];
}
