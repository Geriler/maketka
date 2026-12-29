// Читает напряжение на A0 и пишет в монитор порта (9600 бод) код 0…1023 и вольты.
void setup() {
  Serial.begin(9600);
}

void loop() {
  int code = analogRead(A0);
  Serial.print("A0 = ");
  Serial.print(code);
  Serial.print("  (");
  Serial.print(code * 5.0 / 1023.0, 2);
  Serial.println(" V)");
  delay(500);
}
