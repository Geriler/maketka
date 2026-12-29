#!/bin/sh
# Сборка примеров настоящим ядром Arduino (ArduinoCore-avr) для ATmega328P (Uno, Nano) и ATmega2560 (Mega).
# Нужны avr-gcc и avr-libc; CORE — путь к ArduinoCore-avr. Пишет src/mcu/examples.ts.
set -e
CORE=${CORE:?путь к ArduinoCore-avr}
HERE=$(cd "$(dirname "$0")" && pwd)
OUT=$HERE/build
rm -rf "$OUT"; mkdir -p "$OUT"
build() { # $1 — mcu, $2 — вариант, $3 — плата
  mcu=$1; variant=$2; board=$3
  dir=$OUT/$board; mkdir -p "$dir/core"
  FLAGS="-mmcu=$mcu -DF_CPU=16000000L -DARDUINO=10819 -DARDUINO_AVR_$board -DARDUINO_ARCH_AVR -Os -ffunction-sections -fdata-sections -flto -I$CORE/cores/arduino -I$CORE/variants/$variant"
  for f in "$CORE"/cores/arduino/*.c; do avr-gcc $FLAGS -std=gnu11 -c "$f" -o "$dir/core/$(basename "$f").o"; done
  for f in "$CORE"/cores/arduino/*.cpp; do avr-g++ $FLAGS -std=gnu++11 -fno-exceptions -fno-threadsafe-statics -c "$f" -o "$dir/core/$(basename "$f").o"; done
  for f in "$CORE"/cores/arduino/*.S; do avr-gcc $FLAGS -x assembler-with-cpp -c "$f" -o "$dir/core/$(basename "$f").o"; done
  for ino in "$HERE"/examples/*.ino; do
    name=$(basename "$ino" .ino)
    { echo '#include <Arduino.h>'; cat "$ino"; } > "$dir/$name.cpp"
    avr-g++ $FLAGS -std=gnu++11 -fno-exceptions -fno-threadsafe-statics -c "$dir/$name.cpp" -o "$dir/$name.o"
    avr-gcc -mmcu=$mcu -Os -flto -fuse-linker-plugin -Wl,--gc-sections -o "$dir/$name.elf" "$dir/$name.o" "$dir"/core/*.o -lm
    avr-objcopy -O ihex -R .eeprom "$dir/$name.elf" "$dir/$name.hex"
  done
}
build atmega328p standard UNO
build atmega2560 mega MEGA2560
# Прошивки — в исходник: текст Intel HEX
{
  echo "// Создано firmware/build.sh из firmware/examples/*.ino ядром ArduinoCore-avr ($(cd "$CORE" && git rev-parse --short HEAD 2>/dev/null || echo ?)). Не править руками."
  echo "export const EXAMPLE_HEX: Record<string, { m328p: string; m2560: string }> = {"
  for ino in "$HERE"/examples/*.ino; do
    name=$(basename "$ino" .ino)
    printf '  %s: {\n    m328p: %s,\n    m2560: %s,\n  },\n' "$name" "$(node -e 'process.stdout.write(JSON.stringify(require("fs").readFileSync(process.argv[1],"utf8")))' "$OUT/UNO/$name.hex")" "$(node -e 'process.stdout.write(JSON.stringify(require("fs").readFileSync(process.argv[1],"utf8")))' "$OUT/MEGA2560/$name.hex")"
  done
  echo "};"
} > "$HERE/../src/mcu/examples.ts"
