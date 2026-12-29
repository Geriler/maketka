// Бегущий огонь на выводах 2…9: по очереди зажигает восемь светодиодов.
void setup() {
  for (int pin = 2; pin <= 9; pin++) pinMode(pin, OUTPUT);
}

void loop() {
  for (int pin = 2; pin <= 9; pin++) {
    digitalWrite(pin, HIGH);
    delay(150);
    digitalWrite(pin, LOW);
  }
}
