import * as THREE from "three";
import { holeLabel } from "../model/breadboard";
import type { Arduino } from "../model/types";
import { Avr, F_CPU, MCU_INFO, type McuKind } from "../mcu/avr";
import { BOARDS, type BoardDef, type BoardPin } from "../mcu/boards";
import { EXAMPLE_HEX } from "../mcu/examples";
import { parseHex } from "../mcu/hex";
import type { Simulation } from "../sim/simulation";
import { pinNode } from "../sim/nodes";
import type { Branch } from "../sim/solver";
import { formatSI } from "../sim/resistorCodes";
import { type ComponentView, blackPlastic, disposeGroup, freeTransform, holePos, leadMaterial, mm, tagPickable } from "../view/kit";
import { kv, pill, selectField } from "../view/panel";
import { toolFor, type PartDef } from "./types";

// ─── Электрика выводов — по даташитам ATmega328P (7810D) и ATmega2560 (2549Q), раздел DC Characteristics ───

/** Выход в единице: VOH ≥ 4,2 В при −20 мА и VCC = 5 В — не больше 40 Ом (гарантированное, обычно меньше). */
export const R_HIGH = 40;
/** Выход в нуле: VOL ≤ 0,9 В при 20 мА — не больше 45 Ом. */
export const R_LOW = 45;
/** Подтяжка вывода RPU: 20…50 кОм — середина. */
export const R_PULLUP = 35_000;
/** Вход: утечка не больше 1 мкА — висящий вход уходит к середине питания (по 1 ГОм к каждой шине). */
const R_IN = 1e9;
/** Вход читается нулём ниже 0,3·VCC и единицей выше 0,6·VCC; между — как было. */
export const VIL = 0.3, VIH = 0.6;
/** Абсолютный предел тока вывода — 40 мА; дольше — порт выходит из строя. */
export const PIN_MAX = 0.04;
/** Детектор провала питания: у Uno, Nano и Mega фьюзы ставят BOD на 2,7 В. */
export const BOD = 2.7;
/** RESET: на плате подтяжка 10 кОм к 5 В; сброс, пока он ниже половины питания. */
const R_RESET = 10_000;
/** USB: 5 В от компьютера через кабель и самовосстанавливающийся предохранитель 500 мА. */
const USB_R = 0.5, USB_MAX = 0.5;
/** Выключенный ключ. */
const OFF = 1e9;

interface McuState {
  avr?: Avr;
  hex?: string;
  error?: string;
  /** Уровни входов с гистерезисом, по номеру вывода детали. */
  levels: Map<number, boolean>;
  vcc: number;
  powered: boolean;
  resetHeld: boolean;
  /** Время последнего байта TX и RX (с), чтобы мигать светодиодами. */
  txAt: number;
  rxAt: number;
  tx: number;
  rx: number;
  /** Что ещё отправить в порт из монитора. */
  queue: number[];
}

function stateOf(c: Arduino, sim: Simulation): McuState {
  const key = `${c.id}:mcu`;
  let st = sim.memory.get(key) as McuState | undefined;
  if (!st) {
    st = { levels: new Map(), vcc: 0, powered: false, resetHeld: false, txAt: -1, rxAt: -1, tx: 0, rx: 0, queue: [] };
    sim.memory.set(key, st);
  }
  // Прошивка другая — контроллер новый (как после прошивки: с нуля, ОЗУ и EEPROM чистые)
  if (st.hex !== c.hex) {
    st.hex = c.hex;
    st.avr = undefined;
    st.error = undefined;
    if (c.hex) {
      try {
        st.avr = new Avr(BOARDS[c.board].mcu, c.hex);
      } catch (e) {
        st.error = e instanceof Error ? e.message : String(e);
      }
    }
  }
  return st;
}

/** Ошибка последней загрузки .hex из панели (прошивка тогда не меняется). */
const loadErrors = new Map<string, string>();

const board = (c: Arduino) => BOARDS[c.board];
/** Выводы детали, которые несут свою ветвь: io (первый с таким D — у SDA/SCL Uno второй — связь) и adc. */
function ioPins(b: BoardDef): number[] {
  const seen = new Set<number>();
  return b.pins.flatMap((p, i) => {
    if (p.kind === "adc") return [i];
    if (p.kind !== "io" || seen.has(p.d!)) return [];
    seen.add(p.d!);
    return [i];
  });
}
const firstOf = (b: BoardDef, kind: BoardPin["kind"]) => b.pins.findIndex((p) => p.kind === kind);

/** Напряжение вывода относительно GND платы, В. */
function pinVolts(c: Arduino, sim: Simulation, i: number): number {
  const b = board(c);
  const v = (k: number) => sim.solution.voltage.get(pinNode(c, k)) ?? 0;
  return v(i) - v(firstOf(b, "gnd"));
}

/** Ток, который вывод отдаёт наружу (из контроллера в схему), А. */
export function pinCurrent(c: Arduino, sim: Simulation, i: number): number {
  return sim.branch(`${c.id}:h${i}`).current - sim.branch(`${c.id}:l${i}`).current;
}

/** Ток, который плата берёт от USB, А. */
const usbCurrent = (c: Arduino, sim: Simulation) => (c.usb ? sim.branch(`${c.id}:usb`).current : 0);

/** Порт и бит вывода детали i (у adc — нет). */
function portBit(c: Arduino, i: number): { port: string; bit: number } | undefined {
  const p = board(c).pins[i];
  if (p.kind !== "io") return undefined;
  const m = board(c).map[p.d!];
  return { port: m.port, bit: m.bit };
}

/** Канал АЦП вывода i, если он есть. */
function adcOf(c: Arduino, i: number): number | undefined {
  const p = board(c).pins[i];
  if (p.kind === "adc") return p.ch;
  return p.kind === "io" ? board(c).map[p.d!].adc : undefined;
}

const EXAMPLES: [string, string, string][] = [
  ["blink", "Blink", "мигает светодиод L (вывод 13): секунда горит, секунда нет"],
  ["button", "Кнопка", "кнопка между выводом 2 и GND (внутренняя подтяжка) зажигает L"],
  ["fade", "Fade", "ШИМ на выводе 9: светодиод с резистором плавно разгорается и гаснет"],
  ["lights", "Бегущий огонь", "восемь светодиодов на выводах 2…9 загораются по очереди"],
  ["analog", "Вольтметр", "напряжение на A0 — в монитор порта раз в полсекунды (9600 бод)"],
];

const exampleHex = (name: string, mcu: McuKind) => EXAMPLE_HEX[name]?.[mcu];

/**
 * Скорость порта словами: у 16 МГц точно 9600 не получается (UBRR = 207 с удвоением — 9615 бод,
 * по формуле даташита), поэтому — ближайшая стандартная и отклонение.
 */
function baudText(baud: number): string {
  const std = [300, 1200, 2400, 4800, 9600, 14400, 19200, 28800, 38400, 57600, 76800, 115200, 230400, 250000, 500000, 1000000, 2000000];
  const near = std.reduce((a, b) => (Math.abs(b - baud) < Math.abs(a - baud) ? b : a));
  const err = (baud - near) / near;
  if (Math.abs(err) > 0.025) return `${Math.round(baud)} бод`;
  return Math.abs(err) < 0.0005 ? `${near} бод` : `${near} бод (${err > 0 ? "+" : "−"}${Math.abs(err * 100).toFixed(1).replace(".", ",")} %)`;
}

function arduinoTool(kind: Arduino["board"]) {
  const b = BOARDS[kind];
  const info = MCU_INFO[b.mcu];
  const onTable = kind !== "nano";
  return toolFor<Arduino>()({
    id: `arduino:${kind}`,
    group: "mcu",
    icon: kind === "nano"
      ? `<rect x="5" y="5" width="20" height="8" rx="1" /><path d="M7 5V2M10 5V2M13 5V2M16 5V2M19 5V2M22 5V2M7 13v3M10 13v3M13 13v3M16 13v3M19 13v3M22 13v3" /><rect x="2" y="7" width="3" height="4" />`
      : `<rect x="4" y="3" width="${kind === "mega" ? 24 : 20}" height="12" rx="1" /><rect x="1.5" y="6" width="4" height="5" /><path d="M9 5h${kind === "mega" ? 16 : 12}M9 13h${kind === "mega" ? 16 : 12}" stroke-dasharray="1 1" />`,
    label: kind === "uno" ? "Arduino Uno" : kind === "nano" ? "Arduino Nano" : "Arduino Mega",
    sub: `${info.name}, 16 МГц`,
    title: `${b.name}: ${info.name}, 16 МГц, флеш ${info.flash / 1024} КБ, ОЗУ ${info.sram / 1024} КБ`,
    settings: {},
    name: () => b.name,
    note: () =>
      `<p class="sub">Настоящий контроллер ${info.name} (эмулятор ядра AVR avr8js): прошивку — файл .hex из Arduino IDE («Скетч → Экспорт бинарного файла») или встроенный пример — загрузите в панели платы. Питание — 5 В по USB от компьютера (отключается в панели). Выводы: выход — до 40 мА (предел по даташиту), вход читается нулём ниже 0,3·VCC и единицей выше 0,6·VCC, подтяжка INPUT_PULLUP — 20…50 кОм.</p>` +
      (onTable ? `<p class="sub">Ставится на стол; провода — к гнёздам гребёнок.</p>` : `<p class="sub">Встаёт в макетку поперёк канавки, как DIP-30 на 600 мил: выводы 1…15 (D1/TX, D0/RX, RST, GND, D2…D12) — в ряду f, 16…30 (D13, 3V3, AREF, A0…A7, 5V, RST, GND, VIN) — обратно в ряду b.</p>`),
    editor: () => "",
    set() {},
    create: () => ({ type: "arduino", board: kind, usb: true, hex: exampleHex("blink", b.mcu), firmware: "пример «Blink»" }),
    hint: () => (onTable ? `Нажмите на стол рядом с платой. Провода — к гнёздам гребёнок ${kind === "uno" ? "Uno" : "Mega"}. R — повернуть.` : "Нажмите на отверстие ряда f у канавки — туда встанет вывод 1 (D1/TX): выводы 1…15 — вправо по ряду, 16…30 — обратно в ряду b. R — повернуть."),
    ...(onTable ? { boardRefusal: `${b.name} ставится на стол; к макетке её подключают проводами.` } : {}),
  });
}

export const arduino: PartDef<Arduino> = {
  type: "arduino",
  prefix: "A",
  pins: 0,
  pinCount: (c) => board(c).pins.length,
  pinLabel: (c, i) => (c.board === "nano" ? `${i + 1} ${board(c).pins[i].name}` : board(c).pins[i].name),
  countAs: (c) => ({ name: board(c).name }),
  notInChip: () => "плата Arduino — сама целое устройство: в корпус микросхемы её не прячут",
  onBoard: (c) => c.board === "nano",
  where: (_c, holes) => (holes.length === 30 ? `${holeLabel(holes[0])}…${holeLabel(holes[14])} и ${holeLabel(holes[15])}…${holeLabel(holes[29])}; вывод 1 (D1/TX) — ${holeLabel(holes[0])}` : holes.map(holeLabel).join(", ")),
  layout: () => Array.from({ length: 30 }, (_, i): [number, number] => (i < 15 ? [i, 0] : [29 - i, 6])),
  tools: (["uno", "nano", "mega"] as const).map(arduinoTool),
  polar: () => true,
  noFlip: true,
  label: (c) => board(c).name,
  value: (c) => `${board(c).name} (${MCU_INFO[board(c).mcu].name})`,
  burn: (c) => [`${board(c).name} вышла из строя`, `Через вывод шло больше ${formatSI(PIN_MAX, "А")} — предел по даташиту ${MCU_INFO[board(c).mcu].name}. Светодиод — только через резистор (от 5 В при 10 мА — около 330 Ом), мотор и реле — через транзистор, вывод не замыкать на GND и 5 В.`],
  burnedWord: "ВЫШЛА ИЗ СТРОЯ",
  view: arduinoView,
  dynamic: true,

  schematicParts(c, sim) {
    const b = board(c);
    // На схеме — только выводы, к которым что-то подключено (у Mega их 86)
    const wired = new Set(sim.scene.wires.flatMap((w) => [w.a, w.b]).flatMap((e) => ("comp" in e && e.comp === c.id ? [e.pin] : [])));
    const pins = c.placement.mode === "board" ? b.pins.map((_, i) => i) : b.pins.map((_, i) => i).filter((i) => wired.has(i));
    const shown = pins.length ? pins : [firstOf(b, "5v"), firstOf(b, "gnd")];
    return [{ key: "", pins: shown, box: shown.map((i) => b.pins[i].name), value: b.name, current: usbCurrent(c, sim) }];
  },

  stamp(c, sim, { out, links }) {
    const b = board(c);
    const node = (i: number) => pinNode(c, i);
    const st = stateOf(c, sim);
    const G = node(firstOf(b, "gnd")), V = node(firstOf(b, "5v"));
    // Одноимённые выводы соединены дорожками платы: GND, 5V (и IOREF), RESET, SDA/SCL с A4/A5 у Uno
    const firstD = new Map<number, number>();
    b.pins.forEach((p, i) => {
      if (p.kind === "gnd") links.push([G, node(i)]);
      if (p.kind === "5v" || p.kind === "ioref") links.push([V, node(i)]);
      if (p.kind === "reset") links.push([node(firstOf(b, "reset")), node(i)]);
      if (p.kind === "io") {
        if (firstD.has(p.d!)) links.push([node(firstD.get(p.d!)!), node(i)]);
        else firstD.set(p.d!, i);
      }
    });
    const burned = sim.state(c.id).burned;
    if (c.usb) out.push({ id: `${c.id}:usb`, a: G, b: V, r: USB_R, emf: 5 });
    // Сама плата: контроллер, преобразователь USB, светодиод ON — примерно
    out.push({ id: `${c.id}:idle`, a: V, b: G, r: burned ? OFF : 5 / b.idle });
    const powered = !burned && st.powered;
    const i33 = firstOf(b, "3v3");
    out.push({ id: `${c.id}:3v3`, a: G, b: node(i33), r: powered ? 0.5 : OFF, emf: powered ? 3.3 : 0 });
    for (const kind of ["vin", "aref", "nc"] as const) b.pins.forEach((p, i) => p.kind === kind && out.push({ id: `${c.id}:x${i}`, a: node(i), b: G, r: 1e7 }));
    out.push({ id: `${c.id}:rst`, a: V, b: node(firstOf(b, "reset")), r: R_RESET });
    const avr = powered && !st.resetHeld ? st.avr : undefined;
    for (const i of ioPins(b)) {
      const pb = portBit(c, i);
      const outMode = !!avr && !!pb && avr.isOutput(pb.port, pb.bit);
      let rh = R_IN, rl = R_IN;
      if (outMode) {
        // ШИМ быстрее шага расчёта — выход как источник со средним напряжением: доля d в единице
        const d = avr.duty(pb.port, pb.bit);
        rh = d > 0 ? R_HIGH / d : OFF;
        rl = d < 1 ? R_LOW / (1 - d) : OFF;
      } else if (avr && pb && avr.pullUp(pb.port, pb.bit)) rh = R_PULLUP;
      const branches: Branch[] = [
        { id: `${c.id}:h${i}`, a: V, b: node(i), r: burned ? OFF : rh },
        { id: `${c.id}:l${i}`, a: node(i), b: G, r: burned ? OFF : rl },
      ];
      out.push(...branches);
    }
  },

  /** После шага расчёта: прочитать входы, прогнать контроллер на этот шаг. */
  remember(c, sim) {
    const b = board(c);
    const st = stateOf(c, sim);
    if (sim.state(c.id).burned) return;
    const vcc = pinVolts(c, sim, firstOf(b, "5v"));
    st.vcc = vcc;
    const wasPowered = st.powered;
    st.powered = vcc > BOD;
    const avr = st.avr;
    if (!st.powered || !avr) return;
    // Питание появилось — контроллер стартует с начала (сброс по включению)
    if (!wasPowered) avr.reset();
    st.resetHeld = pinVolts(c, sim, firstOf(b, "reset")) < 0.5 * vcc;
    if (st.resetHeld) return avr.reset();
    for (const i of ioPins(b)) {
      const v = pinVolts(c, sim, i);
      const pb = portBit(c, i);
      if (pb) {
        const was = st.levels.get(i) ?? false;
        const level = v >= VIH * vcc ? true : v <= VIL * vcc ? false : was;
        st.levels.set(i, level);
        avr.setInput(pb.port, pb.bit, level);
      }
      const ch = adcOf(c, i);
      if (ch !== undefined) avr.adc.channelValues[ch] = Math.max(0, Math.min(vcc, v));
    }
    avr.adc.avcc = vcc;
    avr.adc.aref = Math.max(0, pinVolts(c, sim, firstOf(b, "aref")));
    if (st.queue.length && avr.send(st.queue[0])) st.queue.shift();
    const tx = avr.txBytes, rx = avr.rxBytes;
    avr.run(sim.h);
    if (avr.txBytes !== tx) st.txAt = sim.time;
    if (avr.rxBytes !== rx) st.rxAt = sim.time;
  },

  current: (c, sim) => usbCurrent(c, sim),
  voltage: (c, sim) => stateOf(c, sim).vcc,
  power: (c, sim) => {
    const b = board(c);
    return ioPins(b).reduce((s, i) => s + Math.abs(pinCurrent(c, sim, i)) * Math.min(stateOf(c, sim).vcc, Math.abs(stateOf(c, sim).vcc - pinVolts(c, sim, i))), 0);
  },
  load(c, sim) {
    const worst = Math.max(0, ...ioPins(board(c)).map((i) => Math.abs(pinCurrent(c, sim, i))));
    return { ratio: worst / PIN_MAX, what: "ток", limit: `${formatSI(PIN_MAX, "А")} на вывод` };
  },
  thermal: { threshold: 1, rate: 1.5, cooling: 1 },

  visual(c, sim) {
    const st = stateOf(c, sim);
    const b = board(c);
    const i13 = b.pins.findIndex((p) => p.kind === "io" && p.d === 13);
    const pb = portBit(c, i13);
    const avr = st.powered && !st.resetHeld ? st.avr : undefined;
    const l = avr && pb && avr.isOutput(pb.port, pb.bit) ? avr.duty(pb.port, pb.bit) : 0;
    const blink = (at: number) => (at >= 0 && sim.time - at < 0.05 ? 1 : 0);
    return { segments: [l, st.powered ? 1 : 0, blink(st.txAt), blink(st.rxAt)] };
  },

  toggle(c) {
    c.usb = !c.usb;
  },

  edit(c, field, value) {
    if (field === "mcuExample") {
      const hex = exampleHex(value, board(c).mcu);
      if (!hex) return;
      c.hex = hex;
      c.firmware = `пример «${EXAMPLES.find(([k]) => k === value)?.[1] ?? value}»`;
      loadErrors.delete(c.id);
    }
    if (field === "mcuHexName") loadErrors.set(`${c.id}:name`, value);
    if (field === "mcuHex") {
      try {
        parseHex(value, MCU_INFO[board(c).mcu].flash);
        c.hex = value;
        c.firmware = loadErrors.get(`${c.id}:name`) ?? "файл .hex";
        loadErrors.delete(c.id);
      } catch (e) {
        loadErrors.set(c.id, e instanceof Error ? e.message : String(e));
      }
    }
  },

  act(c, act, sim, input) {
    const st = stateOf(c, sim);
    if (act === "mcuReset") {
      st.avr?.reset();
      return true;
    }
    if (act === "mcuSend" && input !== undefined) {
      for (const ch of `${input}\n`) st.queue.push(ch.charCodeAt(0) & 0xff);
      return true;
    }
    if (act === "mcuClear" && st.avr) {
      st.avr.serial = "";
      return true;
    }
    return false;
  },

  readout(c, sim) {
    const st = stateOf(c, sim);
    return `<div class="readout"><span>питание <b>${formatSI(Math.max(0, st.vcc), "В")}</b></span>${c.usb ? `<span>от USB <b>${formatSI(Math.max(0, usbCurrent(c, sim)), "А")}</b></span>` : ""}</div>`;
  },
  status(c, sim) {
    const st = stateOf(c, sim);
    if (st.error) return pill("bad", "ПРОШИВКА НЕ ЧИТАЕТСЯ");
    if (!st.powered) return pill("warn", c.usb ? "НЕТ ПИТАНИЯ" : "НЕТ ПИТАНИЯ: USB ОТКЛЮЧЁН");
    if (!st.avr) return pill("warn", "НЕТ ПРОШИВКИ");
    if (st.resetHeld) return pill("warn", "СБРОС (RESET В НУЛЕ)");
    if (c.usb && usbCurrent(c, sim) > USB_MAX) return pill("warn", "USB: БОЛЬШЕ 500 мА");
    return pill("ok", "РАБОТАЕТ");
  },

  panel(c, sim) {
    const b = board(c);
    const info = MCU_INFO[b.mcu];
    const st = stateOf(c, sim);
    const err = loadErrors.get(c.id);
    const avr = st.powered && !st.resetHeld ? st.avr : undefined;
    // Выводы, которые прошивка сделала выходами или подтянула
    const used = ioPins(b).flatMap((i) => {
      const pb = portBit(c, i);
      if (!avr || !pb) return [];
      if (avr.isOutput(pb.port, pb.bit)) {
        // ШИМ — если за шаг расчёта вывод переключался много раз; иначе — уровень сейчас
        const pwm = avr.toggleCount(pb.port, pb.bit) > 2;
        const level = pwm ? `ШИМ ${Math.round(avr.duty(pb.port, pb.bit) * 100)} %` : avr.level(pb.port, pb.bit) ? "1" : "0";
        return [kv(`${b.pins[i].name} — выход`, `${level}, ${formatSI(pinCurrent(c, sim, i), "А")}`)];
      }
      if (avr.pullUp(pb.port, pb.bit)) return [kv(`${b.pins[i].name} — вход с подтяжкой`, st.levels.get(i) ? "1" : "0")];
      return [];
    });
    const serial = st.avr?.serial ?? "";
    const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    return {
      title: b.name,
      body: `<p class="sub">${info.name}, ${F_CPU / 1e6} МГц: флеш ${info.flash / 1024} КБ, ОЗУ ${info.sram / 1024} КБ, EEPROM ${info.eeprom / 1024} КБ. Связь с компьютером — ${b.usb}.</p>
        ${kv("Прошивка", c.hex ? esc(c.firmware ?? "файл .hex") : "нет")}
        ${st.error ? `<p class="sub">Прошивка не читается: ${esc(st.error)}</p>` : ""}
        ${err ? `<p class="sub">Файл не загружен: ${esc(err)}. Прошивка осталась прежней.</p>` : ""}
        ${selectField("mcuExample", "Встроенный пример", [["", "— выбрать —"], ...EXAMPLES.map(([k, n, about]): [string, string] => [k, `${n}: ${about}`])], "")}
        <div class="field"><label for="f-mcuHex">Своя прошивка (.hex)</label><input id="f-mcuHex" type="file" accept=".hex,.ihx,.txt" data-field="mcuHex" /></div>
        <p class="sub">В Arduino IDE: выберите плату «${b.name.replace(/ R3$/, "")}», «Скетч → Экспорт бинарного файла» — рядом со скетчем появится .ino.hex. Загружайте его (не with_bootloader — подойдёт и он).</p>
        <div class="row"><button class="btn inline" data-act="mcuReset">Сброс (RESET)</button><button class="btn inline" data-act="toggle">${c.usb ? "Отключить USB" : "Подключить USB"}</button></div>
        ${used.join("")}
        <div class="field"><label>Монитор порта${avr?.usart.txEnable ? `, ${baudText(avr.usart.baudRate)}` : ""}</label><pre class="serial" style="max-height:10em;overflow:auto;white-space:pre-wrap;margin:0">${esc(serial.slice(-1200)) || "—"}</pre></div>
        <div class="row"><input id="f-serial" class="btn" type="text" placeholder="Отправить в порт" aria-label="Отправить в порт" /><button class="btn inline" data-act="mcuSend" data-input="f-serial">Отправить</button><button class="btn inline" data-act="mcuClear">Очистить</button></div>
        <p class="sub">Модель: выход — источник ${R_HIGH} Ом (единица) или ${R_LOW} Ом (ноль) — худшее по даташиту; ШИМ быстрее шага расчёта (5 мс), поэтому выход ШИМ даёт среднее напряжение — для яркости светодиода и оборотов мотора этого достаточно, для осциллографа — нет. Питание через VIN и прерывания по смене уровня на Mega не моделируются.</p>`,
    };
  },
};

// ─── 3D-вид ──────────────────────────────────────────────────────────────

const PCB_THICK = mm(1.6);
/** Высота гребёнки Uno и Mega (гнёзда), мм. */
const HEADER_H = 8.5;

/** Текстура платы: цвет и подписи выводов (шелкография). */
function boardTexture(b: BoardDef, kind: Arduino["board"]): THREE.CanvasTexture {
  const px = 8;
  const [W, H] = b.size;
  const cv = document.createElement("canvas");
  cv.width = Math.round(W * px);
  cv.height = Math.round(H * px);
  const g = cv.getContext("2d")!;
  g.fillStyle = "#00739e";
  g.fillRect(0, 0, cv.width, cv.height);
  g.fillStyle = "#f4f7f8";
  g.textAlign = "center";
  g.textBaseline = "middle";
  const label = (t: string, x: number, z: number, size: number) => {
    g.font = `600 ${size * px}px sans-serif`;
    g.fillText(t, x * px, (H - z) * px);
  };
  for (const p of b.pins) {
    // Подпись — внутрь платы от вывода
    const inward = kind === "nano" ? (p.z < 1 ? 2.6 : -2.6) : p.z > H / 2 ? -5.2 : 5.2;
    const short = p.name.replace(/^D(\d+)\/(TX|RX)$/, "$2").replace(/^D(\d+)$/, "$1");
    label(short, p.x + (kind === "nano" ? 3.5 : 0), p.z + (kind === "nano" ? 1.5 : 0) + inward, kind === "nano" ? 1.4 : 1.6);
  }
  label(b.name.toUpperCase(), kind === "nano" ? W * 0.42 : W * 0.55, H * 0.5, kind === "nano" ? 2.2 : 3.6);
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function arduinoView(c: Arduino): ComponentView {
  const b = board(c);
  const group = new THREE.Group();
  const [W, H] = b.size.map(mm);
  const nano = c.board === "nano";
  // Высота платы над поверхностью: Uno и Mega — на стойках, Nano — на штырях над макеткой
  const lift = nano ? mm(9) : mm(3);
  const top = new THREE.MeshStandardMaterial({ map: boardTexture(b, c.board), roughness: 0.55 });
  const edge = new THREE.MeshStandardMaterial({ color: 0x005a7c, roughness: 0.6 });
  const pcb = new THREE.Mesh(new THREE.BoxGeometry(W, PCB_THICK, H), [edge, edge, top, edge, edge, edge]);
  pcb.position.y = lift + PCB_THICK / 2;
  group.add(pcb);
  const surface = lift + PCB_THICK;
  // Место на плате (мм от левого ближнего угла) → локальные координаты
  const at = (x: number, z: number, y = surface) => new THREE.Vector3(mm(x) - W / 2, y, H / 2 - mm(z));
  // Контроллер, разъём USB, кнопка сброса
  const chipMat = new THREE.MeshStandardMaterial({ color: 0x1d1f22, roughness: 0.45 });
  const chipSize: [number, number] = c.board === "uno" ? [35, 9] : c.board === "mega" ? [14, 14] : [7, 7];
  const chipAt = c.board === "uno" ? at(43, 16) : c.board === "mega" ? at(62, 27) : at(20, 9);
  const mcu = new THREE.Mesh(new THREE.BoxGeometry(mm(chipSize[0]), mm(c.board === "uno" ? 4 : 1.2), mm(chipSize[1])), chipMat);
  mcu.position.copy(chipAt).add(new THREE.Vector3(0, mm(c.board === "uno" ? 2 : 0.6), 0));
  group.add(mcu);
  const steel = new THREE.MeshStandardMaterial({ color: 0xb9bec4, metalness: 0.85, roughness: 0.3 });
  const usb = new THREE.Mesh(new THREE.BoxGeometry(mm(nano ? 9 : 16), mm(nano ? 4 : 11), mm(nano ? 7.5 : 12)), steel);
  usb.position.copy(nano ? at(42.5, 9) : at(4, 38)).add(new THREE.Vector3(0, mm(nano ? 2 : 5.5), 0));
  group.add(usb);
  const btn = new THREE.Mesh(new THREE.BoxGeometry(mm(6), mm(3), mm(6)), new THREE.MeshStandardMaterial({ color: 0xd8dbdf, roughness: 0.4 }));
  btn.position.copy(nano ? at(28, 9) : at(6, 49)).add(new THREE.Vector3(0, mm(1.5), 0));
  group.add(btn);
  // Светодиоды L, ON, TX, RX
  const ledColors = [0xffb12b, 0x37e05a, 0xffd23a, 0xffd23a];
  const ledAt = nano ? [at(34, 5), at(34, 13), at(31, 5), at(31, 13)] : c.board === "uno" ? [at(27, 44), at(59, 31), at(27, 40), at(27, 37)] : [at(29, 44), at(86, 35), at(29, 40), at(29, 37)];
  const leds = ledColors.map((color, k) => {
    const m = new THREE.MeshStandardMaterial({ color: 0xf2efe6, emissive: new THREE.Color(color), emissiveIntensity: 0, roughness: 0.3 });
    const led = new THREE.Mesh(new THREE.BoxGeometry(mm(1.6), mm(0.8), mm(0.9)), m);
    led.position.copy(ledAt[k]).add(new THREE.Vector3(0, mm(0.4), 0));
    group.add(led);
    return m;
  });
  // Выводы: у Uno и Mega — гнёзда гребёнок (провод — сверху в гнездо), у Nano — штыри вниз
  const pinsLocal: THREE.Vector3[] = [];
  const header = new THREE.BoxGeometry(mm(2.54), mm(HEADER_H), mm(2.54));
  const hole = new THREE.BoxGeometry(mm(1), mm(0.2), mm(1));
  const holeMat = new THREE.MeshStandardMaterial({ color: 0x050506 });
  const pinGeom = new THREE.CylinderGeometry(mm(0.32), mm(0.32), lift + mm(2.5), 6);
  for (const p of b.pins) {
    if (nano) {
      const pin = new THREE.Mesh(pinGeom, leadMaterial);
      const base = at(p.x + 3.5, p.z + 1.5, 0);
      pin.position.copy(base).add(new THREE.Vector3(0, lift / 2 - mm(1.25), 0));
      group.add(pin);
      pinsLocal.push(base.clone().setY(0));
    } else {
      const h = new THREE.Mesh(header, blackPlastic);
      h.position.copy(at(p.x, p.z, surface + mm(HEADER_H / 2)));
      group.add(h);
      const o = new THREE.Mesh(hole, holeMat);
      o.position.copy(at(p.x, p.z, surface + mm(HEADER_H) + mm(0.05)));
      group.add(o);
      pinsLocal.push(at(p.x, p.z, surface + mm(HEADER_H)));
    }
  }
  let pins: THREE.Vector3[];
  if (c.placement.mode === "free") {
    group.position.set(c.placement.x, 0, c.placement.z);
    group.rotation.y = c.placement.rot;
    pins = pinsLocal.map((p) => freeTransform(c, p));
  } else {
    // Nano на плате: выводы — в отверстиях; плата — над ними, вдоль от вывода 1 к выводу 15
    const p0 = holePos(c.placement.holes[0]), p14 = holePos(c.placement.holes[14]);
    const dir = p14.clone().sub(p0).setY(0).normalize();
    const angle = Math.atan2(-dir.z, dir.x);
    // Раскладка выводов (layout) та же, что у DIP: при любом повороте ряд 1…15 — у ближнего края
    group.rotation.y = angle;
    // Сдвинуть так, чтобы вывод 1 оказался в своём отверстии
    const placed = pinsLocal[0].clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), angle);
    group.position.set(p0.x - placed.x, p0.y, p0.z - placed.z);
    pins = c.placement.holes.map(holePos);
  }
  tagPickable(group, c.id);
  group.updateMatrixWorld(true);
  return {
    group,
    pins,
    hotspot: group.localToWorld(chipAt.clone()),
    update(v) {
      (v.segments ?? []).forEach((x, k) => {
        if (leds[k]) leds[k].emissiveIntensity = Math.min(1, x) * 2.2;
      });
    },
    dispose: () => disposeGroup(group),
  };
}
