#include <WiFi.h>
#include <WebServer.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <Wire.h>
#include <MAX30100_PulseOximeter.h>
#include <hd44780.h>
#include <hd44780ioClass/hd44780_I2Cexp.h>

// =================================================
// WIFI HOTSPOT
// =================================================

const char* AP_SSID = "YOUR_SSID_HERE";
const char* AP_PASS = "YOUR_PASSWORD_HERE";

WebServer server(80);

// =================================================
// PIN CONFIGURATION
// =================================================

#define ONE_WIRE_PIN 4
#define BUZZER_PIN 27

#define LCD_SDA 21
#define LCD_SCL 22

// =================================================
// BUZZER TYPE
// =================================================

// true  = Active buzzer (HIGH turns it ON)
// false = Passive buzzer (uses tone())

const bool ACTIVE_BUZZER = true;

// =================================================
// LCD
// =================================================

hd44780_I2Cexp lcd;

// =================================================
// SENSORS
// =================================================

OneWire oneWire(ONE_WIRE_PIN);
DallasTemperature tempSensor(&oneWire);
PulseOximeter pox;

// =================================================
// SPECIES
// =================================================

const char* SPECIES_NAME[] = {
  "COW",
  "DOG",
  "CAT"
};

// DEMO ALERT LIMITS ONLY {Change readings here}
const float TEMP_ALERT_LIMIT[] = {
  27.0,  // COW 
  29.0,  // DOG
  22.0   // CAT
};

// Default species = COW
int speciesIndex = 0;

// =================================================
// SENSOR VALUES
// =================================================

float lastTemp = NAN;
float heartRate = 0;
float spo2 = 0;

bool max30100Ready = false;
bool tempPending = false;

String systemStatus = "Starting";

// =================================================
// BUZZER VARIABLES
// =================================================

bool buzzerActive = false;

unsigned long buzzerTimer = 0;

const unsigned long BEEP_ON_TIME = 300;
const unsigned long BEEP_OFF_TIME = 700;

// Reset alert only after temperature falls below
// alert limit by this amount.
const float TEMP_HYSTERESIS = 0.5;

// =================================================
// TIMERS
// =================================================

unsigned long lastLCD = 0;
unsigned long lastTempCycle = 0;
unsigned long tempRequestTime = 0;

// =================================================
// BUZZER ON/OFF FUNCTIONS
// =================================================

void buzzerON()
{
  if (ACTIVE_BUZZER)
    digitalWrite(BUZZER_PIN, HIGH);
  else
    tone(BUZZER_PIN, 2200);
}

void buzzerOFF()
{
  if (ACTIVE_BUZZER)
    digitalWrite(BUZZER_PIN, LOW);
  else
    noTone(BUZZER_PIN);
}

// =================================================
// LCD LINE FUNCTION
// =================================================

void printLine(int row, String message)
{
  if (message.length() > 20)
    message = message.substring(0, 20);

  lcd.setCursor(0, row);
  lcd.print(message);

  for (int i = message.length(); i < 20; i++)
    lcd.print(" ");
}

// =================================================
// TEMPERATURE ALERT CONDITION
// =================================================

bool tempAlertStatus()
{
  if (isnan(lastTemp))
    return false;

  return lastTemp >= TEMP_ALERT_LIMIT[speciesIndex];
}

// =================================================
// BUZZER ALERT
// BEEPS REPEATEDLY WHILE TEMP ALERT IS ACTIVE
// =================================================

void updateBuzzer()
{
  unsigned long now = millis();

  if (!tempAlertStatus())
  {
    buzzerOFF();
    buzzerActive = false;
    buzzerTimer = now;
    return;
  }

  // First beep starts immediately on temperature alert
  if (!buzzerActive && buzzerTimer == 0)
  {
    buzzerON();
    buzzerActive = true;
    buzzerTimer = now;
    return;
  }

  if (buzzerActive)
  {
    if (now - buzzerTimer >= BEEP_ON_TIME)
    {
      buzzerOFF();
      buzzerActive = false;
      buzzerTimer = now;
    }
  }
  else
  {
    if (now - buzzerTimer >= BEEP_OFF_TIME)
    {
      buzzerON();
      buzzerActive = true;
      buzzerTimer = now;
    }
  }
}

// =================================================
// SPECIES CHANGE
// =================================================

void setSpecies(int newIndex)
{
  if (newIndex < 0 || newIndex > 2)
    return;

  speciesIndex = newIndex;

  // Reset buzzer timing when species changes
  buzzerOFF();
  buzzerActive = false;
  buzzerTimer = 0;

  Serial.print("Selected Species: ");
  Serial.println(SPECIES_NAME[speciesIndex]);
}

// =================================================
// MOBILE DASHBOARD
// =================================================

void handleRoot()
{
  String page = R"rawliteral(
<!DOCTYPE html>
<html>
<head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>VETSCAN 360</title>

<style>
body {
  font-family: Arial;
  background: #10251b;
  color: white;
  text-align: center;
  margin: 0;
  padding: 15px;
}

h1 { color: #72e6a0; }

.card {
  background: #1d3b2b;
  padding: 17px;
  margin: 12px auto;
  border-radius: 12px;
  max-width: 420px;
}

.value {
  font-size: 29px;
  color: #8fffb4;
  font-weight: bold;
}

button {
  padding: 12px 18px;
  margin: 5px;
  border: none;
  border-radius: 8px;
  background: #397b50;
  color: white;
  font-size: 16px;
}

button.selected {
  background: #8fffb4;
  color: #10251b;
  font-weight: bold;
}

.alert {
  color: #ff7777;
  font-weight: bold;
}
</style>
</head>

<body>

<h1>VETSCAN 360</h1>
<p>Smart Animal Health Scanner</p>

<div class="card">
<h3>Select Animal</h3>

<button id="cow" onclick="chooseSpecies(0)">COW</button>
<button id="dog" onclick="chooseSpecies(1)">DOG</button>
<button id="cat" onclick="chooseSpecies(2)">CAT</button>

<p>Selected: <b id="species">COW</b></p>
</div>

<div class="card">
<h3>Temperature</h3>
<div class="value" id="temp">--</div>
<p>Alert Limit: <span id="limit">--</span> °C</p>
</div>

<div class="card">
<h3>Heart Rate</h3>
<div class="value" id="hr">--</div>
<p>BPM</p>
</div>

<div class="card">
<h3>SpO2</h3>
<div class="value" id="spo2">--</div>
</div>

<div class="card">
<h3>Temperature Alert</h3>
<div class="value" id="alert">Waiting</div>
<p id="buzzer">Buzzer: OFF</p>
</div>

<div class="card">
<h3>System Status</h3>
<div id="status">Starting...</div>
</div>

<script>

async function chooseSpecies(index) {
  try {
    await fetch('/setSpecies?value=' + index);
    updateData();
  } catch(e) {
    console.log(e);
  }
}

async function updateData() {
  try {
    const response = await fetch('/api/data');
    const d = await response.json();

    document.getElementById('species').innerText = d.species;

    document.getElementById('temp').innerText =
      d.temperature === null ? 'Sensor Error' : d.temperature + ' °C';

    document.getElementById('hr').innerText =
      d.heartRate === null ? '--' : d.heartRate;

    document.getElementById('spo2').innerText =
      d.spo2 === null ? '--' : d.spo2 + ' %';

    document.getElementById('limit').innerText = d.limit;

    document.getElementById('alert').innerText =
      d.alert ? 'TEMP ALERT!' : 'NORMAL';

    document.getElementById('alert').className =
      d.alert ? 'value alert' : 'value';

    document.getElementById('buzzer').innerText =
      d.alert ? 'Buzzer: ON (beeping)' : 'Buzzer: OFF';

    document.getElementById('status').innerText = d.status;

    ['cow','dog','cat'].forEach((id, i) => {
      document.getElementById(id).className =
        i === d.speciesIndex ? 'selected' : '';
    });

  } catch(e) {
    document.getElementById('status').innerText =
      'Connection Error';
  }
}

updateData();
setInterval(updateData, 1000);

</script>
</body>
</html>
)rawliteral";

  server.send(200, "text/html", page);
}

// =================================================
// CHANGE SPECIES FROM PHONE
// =================================================

void handleSetSpecies()
{
  if (server.hasArg("value"))
  {
    int value = server.arg("value").toInt();

    if (value >= 0 && value <= 2)
    {
      setSpecies(value);
      server.send(200, "text/plain", "Species Updated");
      return;
    }
  }

  server.send(400, "text/plain", "Invalid Species");
}

// =================================================
// JSON API
// =================================================

void handleApi()
{
  String json = "{";

  json += "\"species\":\"";
  json += SPECIES_NAME[speciesIndex];
  json += "\",";

  json += "\"speciesIndex\":";
  json += String(speciesIndex);
  json += ",";

  json += "\"temperature\":";

  if (isnan(lastTemp))
    json += "null";
  else
    json += String(lastTemp, 1);

  json += ",\"heartRate\":";

  if (heartRate > 0 && heartRate < 250)
    json += String(heartRate, 0);
  else
    json += "null";

  json += ",\"spo2\":";

  if (spo2 > 0 && spo2 <= 100)
    json += String(spo2, 0);
  else
    json += "null";

  json += ",\"limit\":";
  json += String(TEMP_ALERT_LIMIT[speciesIndex], 1);

  json += ",\"alert\":";
  json += tempAlertStatus() ? "true" : "false";

  json += ",\"status\":\"";
  json += systemStatus;
  json += "\"}";

  server.send(200, "application/json", json);
}

// =================================================
// SETUP
// =================================================

void setup()
{
  Serial.begin(115200);
  delay(500);

  pinMode(BUZZER_PIN, OUTPUT);
  buzzerOFF();

  Wire.begin(LCD_SDA, LCD_SCL);
  Wire.setClock(100000);

  // LCD initialization
  int lcdStatus = lcd.begin(20, 4);

  if (lcdStatus)
  {
    Serial.println("LCD Initialization Failed!");
    while (1) delay(100);
  }

  lcd.backlight();
  lcd.clear();

  printLine(0, "VETSCAN 360");
  printLine(1, "Species: COW");
  printLine(2, "Initializing...");
  printLine(3, "Please Wait");

  // DS18B20
  tempSensor.begin();
  tempSensor.setWaitForConversion(false);

  tempSensor.requestTemperatures();

  tempRequestTime = millis();
  lastTempCycle = millis();
  tempPending = true;

  // MAX30100
  Serial.println("Initializing MAX30100...");

  if (pox.begin())
  {
    max30100Ready = true;
    Serial.println("MAX30100 Ready!");
  }
  else
  {
    max30100Ready = false;
    Serial.println("MAX30100 ERROR!");
  }

  // WiFi Access Point
  WiFi.mode(WIFI_AP);

  bool apStarted = WiFi.softAP(AP_SSID, AP_PASS);

  if (apStarted)
  {
    Serial.println("WiFi Hotspot Started");
    Serial.print("SSID: ");
    Serial.println(AP_SSID);
    Serial.print("IP: ");
    Serial.println(WiFi.softAPIP());

    systemStatus = "WiFi Ready";
  }
  else
  {
    systemStatus = "WiFi Error";
    Serial.println("WiFi Hotspot Failed");
  }

  // Web server
  server.on("/", handleRoot);
  server.on("/api/data", handleApi);
  server.on("/setSpecies", handleSetSpecies);

  server.begin();

  lcd.clear();

  printLine(0, "VETSCAN 360 READY");
  printLine(1, "Species: COW");
  printLine(2, "IP: 192.168.4.1");
  printLine(3, "Connect Phone");

  Serial.println("Web Server Started");
}

// =================================================
// MAIN LOOP
// =================================================

void loop()
{
  unsigned long now = millis();

  server.handleClient();

  // MAX30100
  if (max30100Ready)
  {
    pox.update();

    heartRate = pox.getHeartRate();
    spo2 = pox.getSpO2();
  }

  // DS18B20 reading
  if (tempPending && now - tempRequestTime >= 750)
  {
    float t = tempSensor.getTempCByIndex(0);

    if (t != DEVICE_DISCONNECTED_C &&
        !isnan(t) &&
        t > -50 && t < 100)
    {
      lastTemp = t;
    }
    else
    {
      lastTemp = NAN;
      Serial.println("Temperature Sensor Error!");
    }

    tempPending = false;
  }

  // Next temperature conversion
  if (!tempPending && now - lastTempCycle >= 3000)
  {
    tempSensor.requestTemperatures();

    tempRequestTime = now;
    lastTempCycle = now;
    tempPending = true;
  }

  // Update buzzer continuously
  updateBuzzer();

  // Status
  if (isnan(lastTemp))
    systemStatus = "Temperature Error";
  else if (tempAlertStatus())
    systemStatus = "Temperature Alert";
  else if (!max30100Ready)
    systemStatus = "MAX30100 Error";
  else
    systemStatus = "Monitoring";

  // LCD update
  if (now - lastLCD >= 1000)
  {
    lastLCD = now;
    drawLCD();
    printSerial();
  }
}

// =================================================
// LCD DISPLAY
// =================================================

void drawLCD()
{
  printLine(
    0,
    String("Species: ") + SPECIES_NAME[speciesIndex]
  );

  String tempText = "Temp: ";

  if (!isnan(lastTemp))
    tempText += String(lastTemp, 1) + " C";
  else
    tempText += "Sensor Error";

  printLine(1, tempText);

  String vitalText = "HR:";

  if (heartRate > 0 && heartRate < 250)
    vitalText += String(heartRate, 0);
  else
    vitalText += "--";

  vitalText += " SpO2:";

  if (spo2 > 0 && spo2 <= 100)
    vitalText += String(spo2, 0) + "%";
  else
    vitalText += "--";

  printLine(2, vitalText);

  if (tempAlertStatus())
    printLine(3, "TEMP ALERT! BUZZER");
  else if (!max30100Ready)
    printLine(3, "MAX30100 ERROR");
  else
    printLine(3, "System Monitoring");
}

// =================================================
// SERIAL MONITOR
// =================================================

void printSerial()
{
  Serial.println();
  Serial.println("===== VETSCAN 360 =====");

  Serial.print("Species: ");
  Serial.println(SPECIES_NAME[speciesIndex]);

  Serial.print("Temperature: ");

  if (!isnan(lastTemp))
    Serial.print(lastTemp, 1);
  else
    Serial.print("ERROR");

  Serial.println(" C");

  Serial.print("Alert Limit: ");
  Serial.println(TEMP_ALERT_LIMIT[speciesIndex]);

  Serial.print("Heart Rate: ");
  Serial.println(heartRate);

  Serial.print("SpO2: ");
  Serial.println(spo2);

  Serial.print("Temperature Alert: ");
  Serial.println(tempAlertStatus() ? "YES" : "NO");

  Serial.print("Buzzer: ");
  Serial.println(buzzerActive ? "ON" : "OFF");

  Serial.print("WiFi IP: ");
  Serial.println(WiFi.softAPIP());

  Serial.println("=======================");
}
