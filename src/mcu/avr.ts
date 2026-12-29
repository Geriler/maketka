/**
 * Ядро AVR — эмулятор avr8js (MIT, Wokwi) с периферией ATmega328P (Arduino Uno, Nano) или
 * ATmega2560 (Mega): порты, таймеры с ШИМ, USART0, АЦП, EEPROM, внешние прерывания INT.
 * У avr8js готовые настройки только для ATmega328P; для ATmega2560 адреса регистров и номера
 * векторов — из avr-libc (avr/iom2560.h), адрес вектора в словах — номер × 2.
 */
import {
  ADCMuxInputType,
  ADCReference,
  AVRADC,
  AVREEPROM,
  AVRIOPort,
  AVRTimer,
  AVRUSART,
  CPU,
  EEPROMMemoryBackend,
  adcConfig,
  avrInstruction,
  eepromConfig,
  portAConfig,
  portBConfig,
  portCConfig,
  portDConfig,
  portEConfig,
  portFConfig,
  portGConfig,
  portHConfig,
  portJConfig,
  portKConfig,
  portLConfig,
  timer0Config,
  timer1Config,
  timer2Config,
  usart0Config,
  type ADCConfig,
  type AVRPortConfig,
  type AVRTimerConfig,
} from "avr8js";
import { parseHex } from "./hex";

export type McuKind = "m328p" | "m2560";

/** Частота кварца у Uno, Nano и Mega, Гц. */
export const F_CPU = 16_000_000;

export const MCU_INFO: Record<McuKind, { name: string; flash: number; sram: number; eeprom: number; ports: string[] }> = {
  m328p: { name: "ATmega328P", flash: 32 * 1024, sram: 2048, eeprom: 1024, ports: ["B", "C", "D"] },
  m2560: { name: "ATmega2560", flash: 256 * 1024, sram: 8192, eeprom: 4096, ports: ["A", "B", "C", "D", "E", "F", "G", "H", "J", "K", "L"] },
};

const PORTS: Record<string, AVRPortConfig> = { A: portAConfig, B: portBConfig, C: portCConfig, D: portDConfig, E: portEConfig, F: portFConfig, G: portGConfig, H: portHConfig, J: portJConfig, K: portKConfig, L: portLConfig };

/** Внешние прерывания ATmega2560: INT0…3 — PD0…PD3 (EICRA), INT4…7 — PE4…PE7 (EICRB); векторы 1…8. */
const megaInt = (i: number) => ({ EICR: i < 4 ? 0x69 : 0x6a, EIMSK: 0x3d, EIFR: 0x3c, index: i, iscOffset: 2 * (i % 4), interrupt: 2 * (i + 1) });
/** Порты ATmega2560: адреса — как у avr8js (они общие), прерывания смены уровня не подключены. */
function megaPort(name: string): AVRPortConfig {
  const { PIN, DDR, PORT } = PORTS[name];
  if (name === "D") return { PIN, DDR, PORT, externalInterrupts: [0, 1, 2, 3].map(megaInt) };
  if (name === "E") return { PIN, DDR, PORT, externalInterrupts: [null, null, null, null, ...[4, 5, 6, 7].map(megaInt)] };
  return { PIN, DDR, PORT, externalInterrupts: [] };
}

/** Таймеры ATmega2560 (iom2560.h): векторы по номерам, выводы OC — по variants/mega/pins_arduino.h. */
function megaTimers(): AVRTimerConfig[] {
  const P = (n: string) => PORTS[n].PORT;
  const v = (n: number) => 2 * n;
  const t16 = (o: { vec: number; base: number; timsk: number; tifr: number; oc: [string, number][]; ext?: [string, number] }): AVRTimerConfig => ({
    ...timer1Config,
    captureInterrupt: v(o.vec),
    compAInterrupt: v(o.vec + 1),
    compBInterrupt: v(o.vec + 2),
    compCInterrupt: v(o.vec + 3),
    ovfInterrupt: v(o.vec + 4),
    TIFR: o.tifr,
    TCCRA: o.base,
    TCCRB: o.base + 1,
    TCCRC: o.base + 2,
    TCNT: o.base + 4,
    ICR: o.base + 6,
    OCRA: o.base + 8,
    OCRB: o.base + 10,
    OCRC: o.base + 12,
    TIMSK: o.timsk,
    compPortA: P(o.oc[0][0]),
    compPinA: o.oc[0][1],
    compPortB: P(o.oc[1][0]),
    compPinB: o.oc[1][1],
    compPortC: P(o.oc[2][0]),
    compPinC: o.oc[2][1],
    externalClockPort: o.ext ? P(o.ext[0]) : 0,
    externalClockPin: o.ext ? o.ext[1] : 0,
  });
  return [
    { ...timer0Config, compAInterrupt: v(21), compBInterrupt: v(22), ovfInterrupt: v(23), compPortA: P("B"), compPinA: 7, compPortB: P("G"), compPinB: 5, externalClockPort: P("D"), externalClockPin: 7 },
    t16({ vec: 16, base: 0x80, timsk: 0x6f, tifr: 0x36, oc: [["B", 5], ["B", 6], ["B", 7]], ext: ["D", 6] }),
    { ...timer2Config, compAInterrupt: v(13), compBInterrupt: v(14), ovfInterrupt: v(15), compPortA: P("B"), compPinA: 4, compPortB: P("H"), compPinB: 6 },
    t16({ vec: 31, base: 0x90, timsk: 0x71, tifr: 0x38, oc: [["E", 3], ["E", 4], ["E", 5]], ext: ["E", 6] }),
    t16({ vec: 41, base: 0xa0, timsk: 0x72, tifr: 0x39, oc: [["H", 3], ["H", 4], ["H", 5]], ext: ["H", 7] }),
    t16({ vec: 46, base: 0x120, timsk: 0x73, tifr: 0x3a, oc: [["L", 3], ["L", 4], ["L", 5]], ext: ["L", 2] }),
  ];
}

/** АЦП ATmega2560: 16 каналов, каналы 8…15 — с MUX5 (ADCSRB) — коды 0x20…0x27; вектор 29. */
const megaAdc: ADCConfig = {
  ...adcConfig,
  adcInterrupt: 2 * 29,
  numChannels: 16,
  muxInputMask: 0x3f,
  muxChannels: {
    ...Object.fromEntries(Array.from({ length: 8 }, (_, k) => [k, { type: ADCMuxInputType.SingleEnded, channel: k }])),
    ...Object.fromEntries(Array.from({ length: 8 }, (_, k) => [0x20 + k, { type: ADCMuxInputType.SingleEnded, channel: 8 + k }])),
    0x1e: { type: ADCMuxInputType.Constant, voltage: 1.1 },
    0x1f: { type: ADCMuxInputType.Constant, voltage: 0 },
  },
  adcReferences: [ADCReference.AREF, ADCReference.AVCC, ADCReference.Internal1V1, ADCReference.Internal2V56],
};

/** Сколько символов монитора порта хранить. */
const SERIAL_KEEP = 4000;

/**
 * Микроконтроллер с прошивкой. run(t) — прогнать t секунд: входы — уровни, заданные setInput, и
 * напряжения АЦП; после прогона по каждому выводу известно, выход ли он и какую долю времени был
 * в единице (у ШИМ — скважность), — это и видит схема на следующем шаге.
 */
export class Avr {
  readonly kind: McuKind;
  readonly cpu: CPU;
  readonly ports = new Map<string, AVRIOPort>();
  readonly adc: AVRADC;
  readonly usart: AVRUSART;
  /** Что прошивка вывела в последовательный порт (последние SERIAL_KEEP символов). */
  serial = "";
  /** Счётчик отправленных и принятых байтов — мигать светодиодами TX и RX. */
  txBytes = 0;
  rxBytes = 0;
  private readonly flash: Uint16Array;
  private highCycles = new Map<string, Float64Array>();
  private toggles = new Map<string, Uint32Array>();
  private lastValues = new Map<string, number>();
  private lastChange = new Map<string, number>();
  private runStart = 0;

  constructor(kind: McuKind, hex: string) {
    this.kind = kind;
    const info = MCU_INFO[kind];
    const bytes = parseHex(hex, info.flash);
    this.flash = new Uint16Array(bytes.buffer);
    // avr8js кладёт ОЗУ сразу за регистрами (0x100); у ATmega2560 до 0x1FF — ещё расширенные
    // регистры ввода-вывода, ОЗУ — с 0x200 (RAMEND 0x21FF), так что памяти данных на 0x100 больше
    this.cpu = new CPU(this.flash, info.sram + (kind === "m2560" ? 0x100 : 0));
    const mega = kind === "m2560";
    for (const name of info.ports) {
      const port = new AVRIOPort(this.cpu, mega ? megaPort(name) : PORTS[name]);
      this.ports.set(name, port);
      this.highCycles.set(name, new Float64Array(8));
      this.toggles.set(name, new Uint32Array(8));
      this.lastValues.set(name, 0);
      this.lastChange.set(name, 0);
      port.addListener((value, prev) => {
        this.integrate(name, prev);
        const t = this.toggles.get(name)!;
        for (let k = 0; k < 8; k++) if ((value ^ prev) & (1 << k)) t[k]++;
        this.lastValues.set(name, value);
      });
    }
    for (const cfg of mega ? megaTimers() : [timer0Config, timer1Config, timer2Config]) new AVRTimer(this.cpu, cfg);
    this.usart = new AVRUSART(this.cpu, mega ? { ...usart0Config, rxCompleteInterrupt: 2 * 25, dataRegisterEmptyInterrupt: 2 * 26, txCompleteInterrupt: 2 * 27 } : usart0Config, F_CPU);
    this.usart.onByteTransmit = (b) => {
      this.txBytes++;
      this.serial = (this.serial + String.fromCharCode(b)).slice(-SERIAL_KEEP);
    };
    this.adc = new AVRADC(this.cpu, mega ? megaAdc : adcConfig);
    new AVREEPROM(this.cpu, new EEPROMMemoryBackend(info.eeprom), mega ? { ...eepromConfig, eepromReadyInterrupt: 2 * 30 } : eepromConfig);
  }

  /** Сброс: с нулевого адреса, регистры и ОЗУ — как после включения (флеш и EEPROM остаются). */
  reset(): void {
    this.cpu.reset();
    this.usart.reset();
  }

  /** Уровень на входе: что прочитает PINx. */
  setInput(port: string, bit: number, high: boolean): void {
    this.ports.get(port)?.setPin(bit, high);
  }

  /** Байт в последовательный порт, как из монитора порта; false — приёмник ещё занят. */
  send(byte: number): boolean {
    const ok = !!this.usart.writeByte(byte);
    if (ok) this.rxBytes++;
    return ok;
  }

  /** Время в единице до сих пор: накопить по старому значению порта. */
  private integrate(name: string, value: number): void {
    const now = this.cpu.cycles;
    const dt = now - this.lastChange.get(name)!;
    if (dt > 0) {
      const acc = this.highCycles.get(name)!;
      for (let k = 0; k < 8; k++) if (value & (1 << k)) acc[k] += dt;
    }
    this.lastChange.set(name, now);
  }

  /** Прогнать seconds секунд (по тактам 16 МГц). */
  run(seconds: number): void {
    const cpu = this.cpu;
    this.runStart = cpu.cycles;
    for (const name of this.ports.keys()) {
      this.highCycles.get(name)!.fill(0);
      this.toggles.get(name)!.fill(0);
      this.lastChange.set(name, cpu.cycles);
    }
    const end = cpu.cycles + Math.round(seconds * F_CPU);
    while (cpu.cycles < end) {
      avrInstruction(cpu);
      cpu.tick();
    }
    for (const name of this.ports.keys()) this.integrate(name, this.lastValues.get(name)!);
  }

  /** Сколько раз вывод переключился за последний прогон (у ШИМ — много). */
  toggleCount(port: string, bit: number): number {
    return this.toggles.get(port)?.[bit] ?? 0;
  }

  /** Уровень выхода сейчас (в конце прогона). */
  level(port: string, bit: number): boolean {
    return !!((this.lastValues.get(port) ?? 0) & (1 << bit));
  }

  /** Вывод — выход (DDR = 1)? */
  isOutput(port: string, bit: number): boolean {
    const cfg = this.ports.get(port)?.portConfig;
    return !!cfg && !!(this.cpu.data[cfg.DDR] & (1 << bit));
  }

  /** Подтяжка включена (вход и PORT = 1)? */
  pullUp(port: string, bit: number): boolean {
    const cfg = this.ports.get(port)?.portConfig;
    return !!cfg && !this.isOutput(port, bit) && !!(this.cpu.data[cfg.PORT] & (1 << bit));
  }

  /** Доля времени в единице за последний прогон, 0…1. */
  duty(port: string, bit: number): number {
    const total = this.cpu.cycles - this.runStart;
    if (total <= 0) return this.level(port, bit) ? 1 : 0;
    return Math.min(1, (this.highCycles.get(port)?.[bit] ?? 0) / total);
  }
}
