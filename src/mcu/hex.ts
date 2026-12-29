/**
 * Разбор прошивки в формате Intel HEX (как её выдаёт Arduino IDE: «Скетч → Экспорт бинарного
 * файла»): записи данных (00), конца (01) и расширенного адреса (02 — сегмент, 04 — линейный).
 */
export function parseHex(text: string, flashBytes: number): Uint8Array {
  const out = new Uint8Array(flashBytes).fill(0xff);
  let base = 0;
  let any = false;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const [n, line] of lines.entries()) {
    if (!line.startsWith(":") || line.length < 11 || (line.length - 1) % 2) throw new Error(`строка ${n + 1}: не запись Intel HEX`);
    const bytes = line.slice(1).match(/../g)!.map((h) => {
      const v = parseInt(h, 16);
      if (Number.isNaN(v)) throw new Error(`строка ${n + 1}: не шестнадцатеричное число`);
      return v;
    });
    const len = bytes[0];
    if (bytes.length !== len + 5) throw new Error(`строка ${n + 1}: длина записи не сходится`);
    if (bytes.reduce((s, b) => s + b, 0) & 0xff) throw new Error(`строка ${n + 1}: контрольная сумма не сходится`);
    const addr = (bytes[1] << 8) | bytes[2];
    const type = bytes[3];
    const data = bytes.slice(4, 4 + len);
    if (type === 0) {
      for (let i = 0; i < len; i++) {
        const a = base + addr + i;
        if (a >= flashBytes) throw new Error(`прошивка не помещается во флеш: адрес ${a.toString(16)} при ${flashBytes / 1024} КБ`);
        out[a] = data[i];
      }
      any = true;
    } else if (type === 1) break;
    else if (type === 2) base = ((data[0] << 8) | data[1]) << 4;
    else if (type === 4) base = ((data[0] << 8) | data[1]) << 16;
  }
  if (!any) throw new Error("в файле нет данных прошивки");
  return out;
}
