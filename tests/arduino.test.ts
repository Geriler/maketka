import { describe, expect, it } from "vitest";
import type { Arduino, Component, Endpoint, Scene } from "../src/model/types";
import { Simulation } from "../src/sim/simulation";
import { BOARDS } from "../src/mcu/boards";
import { EXAMPLE_HEX } from "../src/mcu/examples";
import { PIN_MAX, R_HIGH, pinCurrent } from "../src/parts/arduino";

const free = () => ({ mode: "free" as const, x: 0, z: 0, rot: 0 });
const scene = (components: Component[], nets: [Endpoint, Endpoint][]): Scene => ({
  components,
  wires: nets.map(([a, b], i) => ({ id: `W${i}`, a, b, color: "" })),
  boards: [],
});
/** Вывод платы по подписи (первый с таким именем). */
const P = (board: Arduino["board"], id: string, name: string): Endpoint => ({ comp: id, pin: BOARDS[board].pins.findIndex((p) => p.name === name) });
const uno = (hex: string | undefined, extra: Partial<Arduino> = {}): Arduino => ({ id: "A1", type: "arduino", board: "uno", usb: true, hex, placement: free(), ...extra });
const led = (id: string): Component => ({ id, type: "led", color: "red", placement: free() });
const res = (id: string, ohms: number): Component => ({ id, type: "resistor", variant: "tht", ohms, smdSize: "0805", placement: free() });
/** Пройти t секунд шагами по 50 мс, после каждого — что вернёт f. */
function run<T>(sim: Simulation, t: number, f: () => T): T[] {
  const out: T[] = [];
  for (let i = 0; i < Math.round(t / 0.05); i++) {
    sim.step(0.05);
    out.push(f());
  }
  return out;
}

describe("Arduino в песочнице", () => {
  it("у каждой платы выводы: Uno 32, Nano 30, Mega 86; у Nano вывод 30 — VIN, напротив D1/TX", () => {
    expect(BOARDS.uno.pins.length).toBe(32);
    expect(BOARDS.nano.pins.length).toBe(30);
    expect(BOARDS.mega.pins.length).toBe(86);
    expect(BOARDS.nano.pins[0].name).toBe("D1/TX");
    expect(BOARDS.nano.pins[29].name).toBe("VIN");
    // Все цифровые D0…D53 у Mega — по разу (SDA и SCL — те же D20, D21)
    const ds = BOARDS.mega.pins.filter((p) => p.kind === "io" && !/^A|SDA|SCL/.test(p.name)).map((p) => p.d).sort((a, b) => a! - b!);
    expect(ds).toEqual(Array.from({ length: 54 }, (_, k) => k));
  });
  it("Uno + Blink: светодиод с резистором 330 Ом на D13 мигает раз в секунду, ток — около 9 мА", () => {
    const sc = scene([uno(EXAMPLE_HEX.blink.m328p), res("R1", 330), led("HL1")], [
      [P("uno", "A1", "D13"), { comp: "R1", pin: 0 }],
      [{ comp: "R1", pin: 1 }, { comp: "HL1", pin: 0 }],
      [{ comp: "HL1", pin: 1 }, P("uno", "A1", "GND")],
    ]);
    const sim = new Simulation(sc);
    sim.solve();
    const i = run(sim, 4.2, () => sim.current(sc.components[2]));
    const on = i.map((x) => x > 0.005);
    // Горит ~1 с, гаснет ~1 с: переходов 3–4 за 4 с, и в каждом полупериоде ~20 шагов по 50 мс
    const flips = on.filter((x, k) => k > 0 && x !== on[k - 1]).length;
    expect(flips).toBeGreaterThanOrEqual(3);
    expect(flips).toBeLessThanOrEqual(5);
    const peak = Math.max(...i);
    // (5 − 1,8) / (330 + 40) ≈ 8,6 мА; с моделью светодиода — 7…10 мА
    expect(peak).toBeGreaterThan(0.007);
    expect(peak).toBeLessThan(0.011);
    expect(sim.state("A1").burned).toBe(false);
  }, 120000);
  it("без USB и без питания на 5V — не работает; от блока питания на 5V — работает", () => {
    const sc = scene([uno(EXAMPLE_HEX.blink.m328p, { usb: false }), res("R1", 330), led("HL1")], [
      [P("uno", "A1", "D13"), { comp: "R1", pin: 0 }],
      [{ comp: "R1", pin: 1 }, { comp: "HL1", pin: 0 }],
      [{ comp: "HL1", pin: 1 }, P("uno", "A1", "GND")],
    ]);
    const sim = new Simulation(sc);
    sim.solve();
    expect(Math.max(...run(sim, 1.5, () => sim.current(sc.components[2])))).toBeLessThan(1e-4);
    sc.components.push({ id: "G1", type: "psu", volts: 5, amps: 1, on: true, placement: free() });
    sc.wires.push({ id: "WP1", a: { comp: "G1", pin: 1 }, b: P("uno", "A1", "5V"), color: "" }, { id: "WP2", a: { comp: "G1", pin: 0 }, b: P("uno", "A1", "GND"), color: "" });
    sim.solve();
    expect(Math.max(...run(sim, 1.5, () => sim.current(sc.components[2])))).toBeGreaterThan(0.007);
  }, 120000);
  it("кнопка на D2 к GND (INPUT_PULLUP): нажата — горит L (D13 в единице), отпущена — нет", () => {
    const sc = scene([uno(EXAMPLE_HEX.button.m328p), { id: "SB1", type: "button", placement: free() }, res("R1", 330), led("HL1")], [
      [P("uno", "A1", "D2"), { comp: "SB1", pin: 0 }],
      [{ comp: "SB1", pin: 1 }, P("uno", "A1", "GND")],
      [P("uno", "A1", "D13"), { comp: "R1", pin: 0 }],
      [{ comp: "R1", pin: 1 }, { comp: "HL1", pin: 0 }],
      [{ comp: "HL1", pin: 1 }, P("uno", "A1", "GND")],
    ]);
    const sim = new Simulation(sc);
    sim.solve();
    const ledI = () => sim.current(sc.components[3]);
    expect(Math.max(...run(sim, 0.3, ledI))).toBeLessThan(1e-4);
    sim.held.add("SB1");
    sim.solve();
    expect(run(sim, 0.2, ledI).at(-1)!).toBeGreaterThan(0.007);
    sim.held.delete("SB1");
    sim.solve();
    expect(run(sim, 0.2, ledI).at(-1)!).toBeLessThan(1e-4);
  }, 120000);
  it("потенциометр на A0: вольтметр в монитор порта показывает его напряжение", () => {
    const sc = scene([uno(EXAMPLE_HEX.analog.m328p), { id: "R1", type: "pot", ohms: 10_000, position: 0.3, placement: free() }], [
      [P("uno", "A1", "5V"), { comp: "R1", pin: 2 }],
      [{ comp: "R1", pin: 0 }, P("uno", "A1", "GND")],
      [{ comp: "R1", pin: 1 }, P("uno", "A1", "A0")],
    ]);
    const sim = new Simulation(sc);
    sim.solve();
    run(sim, 1.2, () => 0);
    const st = sim.memory.get("A1:mcu") as { avr: { serial: string } };
    const v = Number(st.avr.serial.match(/\(([\d.]+) V\)/)?.[1]);
    // Движок на 0,3 от общего: около 1,5 В (питание от USB под нагрузкой — чуть ниже 5 В)
    expect(v).toBeGreaterThan(1.4);
    expect(v).toBeLessThan(1.6);
  }, 120000);
  it("Fade: ШИМ на D9 — ток светодиода меняется плавно, не только «0 или полный»", () => {
    const sc = scene([uno(EXAMPLE_HEX.fade.m328p), res("R1", 330), led("HL1")], [
      [P("uno", "A1", "D9"), { comp: "R1", pin: 0 }],
      [{ comp: "R1", pin: 1 }, { comp: "HL1", pin: 0 }],
      [{ comp: "HL1", pin: 1 }, P("uno", "A1", "GND")],
    ]);
    const sim = new Simulation(sc);
    sim.solve();
    const i = run(sim, 3, () => sim.current(sc.components[2]));
    const mid = i.filter((x) => x > 0.001 && x < 0.006).length;
    expect(mid).toBeGreaterThan(5);
  }, 120000);
  /** Пример «Кнопка» с нажатой кнопкой: D13 в единице постоянно. */
  const held = (load: [Endpoint, Endpoint][], extra: Component[] = []) => {
    const sc = scene([uno(EXAMPLE_HEX.button.m328p), { id: "SB1", type: "button", placement: free() }, ...extra], [
      [P("uno", "A1", "D2"), { comp: "SB1", pin: 0 }],
      [{ comp: "SB1", pin: 1 }, P("uno", "A1", "GND")],
      ...load,
    ]);
    const sim = new Simulation(sc);
    sim.held.add("SB1");
    sim.solve();
    return { sc, sim };
  };
  const d13 = BOARDS.uno.pins.findIndex((p) => p.name === "D13");
  it("светодиод без резистора: ток упирается в выход (~40 Ом) — около 60 мА; первым сгорает светодиод", () => {
    const { sc, sim } = held([[P("uno", "A1", "D13"), { comp: "HL1", pin: 0 }], [{ comp: "HL1", pin: 1 }, P("uno", "A1", "GND")]], [led("HL1")]);
    const peak = Math.max(...run(sim, 0.3, () => pinCurrent(sc.components[0] as Arduino, sim, d13)));
    expect(peak).toBeGreaterThan(PIN_MAX);
    expect(peak).toBeLessThan(5 / R_HIGH);
    run(sim, 3, () => 0);
    expect(sim.state("HL1").burned).toBe(true);
  }, 120000);
  it("вывод в единице, замкнутый на GND: больше 100 мА — плата выходит из строя, выход больше не тянет", () => {
    const { sc, sim } = held([[P("uno", "A1", "D13"), P("uno", "A1", "GND")]]);
    const i = run(sim, 0.2, () => pinCurrent(sc.components[0] as Arduino, sim, d13));
    expect(i.at(-1)!).toBeGreaterThan(0.1);
    run(sim, 3, () => 0);
    expect(sim.state("A1").burned).toBe(true);
    expect(Math.abs(pinCurrent(sc.components[0] as Arduino, sim, d13))).toBeLessThan(1e-6);
  }, 120000);
  it("Nano в макетке и Mega на столе: Blink мигает", () => {
    for (const b of ["nano", "mega"] as const) {
      const hex = EXAMPLE_HEX.blink[BOARDS[b].mcu];
      const sc = scene([{ id: "A1", type: "arduino", board: b, usb: true, hex, placement: free() } as Arduino, res("R1", 330), led("HL1")], [
        [P(b, "A1", "D13"), { comp: "R1", pin: 0 }],
        [{ comp: "R1", pin: 1 }, { comp: "HL1", pin: 0 }],
        [{ comp: "HL1", pin: 1 }, P(b, "A1", "GND")],
      ]);
      const sim = new Simulation(sc);
      sim.solve();
      const on = run(sim, 2.4, () => sim.current(sc.components[2]) > 0.005);
      expect(on.slice(2, 18).every(Boolean), b).toBe(true);
      expect(on.slice(23, 38).some(Boolean), b).toBe(false);
    }
  }, 120000);
});
