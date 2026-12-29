import { describe, expect, it } from "vitest";
import { Avr } from "../src/mcu/avr";
import { parseHex } from "../src/mcu/hex";
import { EXAMPLE_HEX } from "../src/mcu/examples";

describe("ядро AVR", () => {
  it("Intel HEX: данные, контрольная сумма, конец", () => {
    const b = parseHex(":0400000001020304F2\n:00000001FF\n", 16);
    expect([...b.slice(0, 5)]).toEqual([1, 2, 3, 4, 0xff]);
    expect(() => parseHex(":0400000001020304F3\n", 16)).toThrow(/контрольная сумма/);
    expect(() => parseHex(":00000001FF\n", 16)).toThrow(/нет данных/);
  });
  for (const [kind, port, bit] of [["m328p", "B", 5], ["m2560", "B", 7]] as const)
    it(`${kind}: Blink — D13 (P${port}${bit}) секунду в единице, секунду в нуле`, () => {
      const avr = new Avr(kind, EXAMPLE_HEX.blink[kind]);
      const t0 = performance.now();
      const seen: number[] = [];
      for (let i = 0; i < 40; i++) {
        avr.run(0.1);
        seen.push(avr.duty(port, bit));
      }
      const ms = performance.now() - t0;
      expect(avr.isOutput(port, bit)).toBe(true);
      // 0…1 с — горит, 1…2 — нет, 2…3 — горит (первая десятая — запуск main и setup)
      expect(seen.slice(1, 9).every((d) => d === 1)).toBe(true);
      expect(seen.slice(11, 19).every((d) => d === 0)).toBe(true);
      expect(seen.slice(21, 29).every((d) => d === 1)).toBe(true);
      console.log(kind, "4 с прошивки за", Math.round(ms), "мс");
    }, 60000);
  for (const [kind, port, bit] of [["m328p", "B", 1], ["m2560", "H", 6]] as const)
    it(`${kind}: Fade — ШИМ на выводе 9 (P${port}${bit}): доля единицы растёт`, () => {
      const avr = new Avr(kind, EXAMPLE_HEX.fade[kind]);
      const d: number[] = [];
      for (let i = 0; i < 30; i++) {
        avr.run(0.03);
        d.push(avr.duty(port, bit));
      }
      expect(d[25]).toBeGreaterThan(d[5] + 0.3);
      expect(d.some((x) => x > 0.05 && x < 0.95)).toBe(true);
    }, 60000);
  for (const [kind, port, bit] of [["m328p", "D", 2], ["m2560", "E", 4]] as const)
    it(`${kind}: кнопка на выводе 2 — подтяжка, ноль зажигает D13`, () => {
      const avr = new Avr(kind, EXAMPLE_HEX.button[kind]);
      const led: [string, number] = kind === "m328p" ? ["B", 5] : ["B", 7];
      avr.setInput(port, bit, true);
      avr.run(0.05);
      expect(avr.pullUp(port, bit)).toBe(true);
      expect(avr.duty(...led)).toBe(0);
      avr.setInput(port, bit, false);
      avr.run(0.01);
      expect(avr.duty(...led)).toBeGreaterThan(0.9);
    }, 60000);
  for (const kind of ["m328p", "m2560"] as const)
    it(`${kind}: АЦП и монитор порта — 2,5 В на A0: код 512 (по даташиту ADC = Vin·1024/Vref)`, () => {
      const avr = new Avr(kind, EXAMPLE_HEX.analog[kind]);
      avr.adc.channelValues[0] = 2.5;
      avr.run(1.2);
      expect(avr.serial).toMatch(/A0 = 512\s+\(2\.50 V\)/);
    }, 60000);
});
