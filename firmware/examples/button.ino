// Кнопка между выводом 2 и GND (внутренняя подтяжка): нажата — горит светодиод на выводе 13.
void setup() {
  pinMode(2, INPUT_PULLUP);
  pinMode(LED_BUILTIN, OUTPUT);
}

void loop() {
  digitalWrite(LED_BUILTIN, digitalRead(2) == LOW ? HIGH : LOW);
}
