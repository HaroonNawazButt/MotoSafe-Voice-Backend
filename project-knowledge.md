# MotoSafe project knowledge
<!--
  What the voice assistant knows about the MotoSafe project.
  HOW TO EDIT: each "## " heading starts a section. The "Keywords:" line under it lists words that make the
  assistant read that section (any word or phrase, comma-separated). The Overview section is used for every
  project question. Keep sentences plain: the assistant speaks its answers. Push to Render after editing .
-->

## Overview
Keywords: motosafe, moto safe, project, پروجیکٹ, موٹو سیف, fyp, final year project, purpose of, who is it for, target users, main idea, goal of, aim of, features
MotoSafe is an AI-powered smart motorcycle helmet safety system, built as a final year project. It combines a smart helmet, an Android mobile app and a cloud server into one safety system.
Its goals are to detect unsafe riding, prevent accidents, detect an accident the moment it happens, warn the rider by voice, alert emergency contacts automatically, give hands-free voice navigation, and keep a ride history.
The main users are motorcycle riders, especially teenagers and young riders. Parents and guardians are the second group: they get alerted in dangerous situations such as an accident or rider drowsiness.
Main features: accident detection, drowsiness detection, emergency alerts to contacts, a voice assistant in the helmet and app, voice turn-by-turn navigation, ride history, and a camera-based lane change detection model (prototype).

## Hardware components
Keywords: component, hardware, parts, sensor, sensors, esp32, esp, microcontroller, board, mpu6050, mpu, accelerometer, gyroscope, gyro, tilt, camera, ov3660, mic, microphone, inmp441, speaker, amplifier, max98357, buzzer, push button, talk button, which battery, battery type, battery do, power supply, buck, boost, circuit, pins, wiring, made of, built with
The helmet's controller is an ESP32-S3 CAM board with an OV3660 camera. It has Wi-Fi, two processor cores and extra PSRAM memory for audio and camera frames.
Sensors: an MPU6050 motion sensor (accelerometer plus gyroscope) on I2C pins 41 and 42, read 20 times a second, and a digital tilt sensor on GPIO 2.
Audio: an INMP441 digital I2S microphone on pins 38, 39 and 40, and a MAX98357A I2S amplifier with a small speaker on pins 47, 48 and 21. A buzzer on GPIO 14 gives beeps and alarms.
Controls: one push-to-talk button on GPIO 3. A short press talks to the assistant; holding it for one second cancels.
Power: a single-cell lithium battery with a TP4056 charging and protection board. The final power design uses a 3.3 volt buck-boost converter so the ESP32 gets a steady 3.3 volts from full to empty, with a large capacitor to absorb Wi-Fi current spikes and the speaker amplifier fed straight from the battery. Battery level is read through a 100k and 100k voltage divider on GPIO 1.

## Software and tech stack
Keywords: tech stack, technology, technologies, software, stack, language, languages, framework, react native, expo, javascript, node, nodejs, render, firmware, arduino, c++, freertos, groq, whisper, llm, ai model, qwen, orpheus, google, firebase, database, backend, frontend, server, cloud, api, built using, tools
Helmet firmware: C++ with the Arduino framework on the ESP32 (Arduino-ESP32 core 3.3), split into FreeRTOS tasks: a sensor task at 20 Hz, a Firebase task, the voice assistant task, a direction polling task, and the camera and WebSocket servers.
Mobile app: React Native with Expo and Expo Router, written in JavaScript. It uses expo-location for GPS, expo-battery, expo-speech, expo-sms, AsyncStorage for saved contacts and settings, and the Firebase Realtime Database for live helmet data.
Cloud server: Node.js with no extra libraries, hosted on Render. It runs the voice assistant and voice navigation.
AI services: Groq hosts the speech-to-text model (Whisper large v3), the language model (Qwen 3, 32 billion parameters) and the English voice (Orpheus). Google Cloud Text-to-Speech provides the Urdu voice.
Maps and data: OpenStreetMap services (Photon and Nominatim for place search, OSRM for routes), with Google Places and Routes as an optional upgrade, and Open-Meteo for weather.
Database: Firebase Realtime Database, which carries live sensor values, helmet status and alerts from the helmet to the app.

## How the helmet, phone and server connect
Keywords: connect, connected, connection, communicate, communication, link, wifi, wi-fi, hotspot, internet, bluetooth, firebase, data flow, architecture, how does it work, how it works, send data, websocket, network
The helmet connects to the internet over Wi-Fi, usually through the rider's phone hotspot. There is no Bluetooth link.
Helmet to app: the helmet writes its data to the Firebase Realtime Database: sensor values every 3 seconds, helmet status and battery every 30 seconds, and accident or drowsiness alerts instantly. The app listens to Firebase and updates the dashboard in real time.
Helmet to server: for voice, the helmet sends the rider's recorded speech to the cloud server over HTTPS and plays back the spoken reply. It also asks the server every 3 seconds whether there is a navigation direction to say.
App to server: the app sends the phone's battery, GPS location and helmet status to the server, sends questions from the in-app assistant, and streams GPS once a second while navigating. The server sends the app actions to carry out, such as calling a contact or sending an SOS.
The helmet and the phone never talk to each other directly; both talk to the cloud, so it works on any network with internet. The helmet also runs local WebSocket servers on ports 82 and 83 for the live camera and the dataset recorder page.

## Accident detection
Keywords: accident, crash, impact, fall, collision, crash detection, accident detection, g force, g-force, sensor fusion, false alarm, false positive, emergency, hadsa, ایکسیڈنٹ, حادثہ
Accident detection uses sensor fusion so that a pothole or a dropped helmet does not cause a false alarm. Two things must both happen.
First, the MPU6050 measures a sudden impact above 3 g of total acceleration. This opens a 2 second window.
Second, within that window the tilt sensor must report the helmet tilted continuously for at least half a second, which means the rider has gone down.
When both happen, the helmet sounds the buzzer and a spoken alarm, and writes an accident alert to Firebase with the impact force. The app then shows the emergency SOS screen, vibrates, and prepares an SMS with the rider's location for the emergency contacts.
The alert clears by itself after 30 seconds, or earlier if the rider cancels it. A test alert can also be triggered from the app for demonstrations.

## Drowsiness detection
Keywords: drowsiness, drowsy, sleepy, sleep, fatigue, tired, nod, nodding, head nod, doze, dozing, pitch, yawning, neend, ungh, نیند, اونگھ
Drowsiness detection watches the rider's head angle (pitch) with the MPU6050 accelerometer, 20 times a second.
A nod is counted when the head drops forward by more than 20 degrees and then comes back up, which is what happens when a sleepy rider dozes off.
Three nods within 15 seconds trigger a drowsiness alert. The helmet beeps and plays a spoken warning to take a break, and writes the alert to Firebase so the app shows a red warning.
The drowsiness level from 0 to 3 is also sent live: level 1 or 2 shows a yellow warning in the app, level 3 is the full alert. Alerts are at least 8 seconds apart, and an alert clears after 15 seconds.

## Lane change detection
Keywords: lane, lane change, lane detection, camera, model, machine learning, ml, dataset, computer vision, vision, training, accuracy, frames, yolo, cnn
Lane change detection combines the helmet camera with the MPU6050 gyroscope. The dataset was recorded on real rides: the helmet camera frames and sensor readings were saved while the rider tapped labels on the phone, such as lane left, lane right, head turn and normal.
The camera features include how strongly a lane line crosses the centre of the image, how the lane line slides sideways, and how the near road moves sideways compared with the distant view. The yaw gyroscope separates a real lane change from a head turn or shoulder check.
The model is a random forest trained on 4 rides, 17.5 minutes and 8,862 frames, with 61 lane change events. Version 0.2 catches 72 percent of lane changes with about 0.6 false alarms per minute, and none of the 12 head turns were mistaken for lane changes. Each ride was tested by a model trained only on the other rides.
Lane change detection is still a prototype: it is not yet running live during rides. More training rides and running it on the cloud server are planned future work.

## Voice assistant
Keywords: assistant, voice assistant, how do you work, who are you, what can you do, speech recognition, speech to text, text to speech, languages, urdu, roman urdu, commands
The voice assistant works from the helmet or from the app. In the helmet, the rider presses the button and speaks; the helmet records until the rider stops talking, sends the audio to the cloud server, and plays the spoken answer.
On the server, Whisper turns speech into text. Simple commands such as navigation, stop navigation, call emergency contact and SOS are recognised directly. Other questions go to the language model together with live data: battery levels, location, helmet safety status and the current navigation.
The answer is turned back into speech and streamed to the helmet. It understands and replies in English, Roman Urdu and Urdu.
If the helmet is off, the phone speaks the reply instead.

## Voice navigation
Keywords: navigation, navigate, directions, route, map, maps, turn by turn, gps, reroute, destination
The rider says, for example, go to LUMS, or LUMS le chalo. The server finds the place, plans the route and follows the ride using the phone's GPS, sent once a second.
It speaks a warning about 250 metres before each turn, a turn now prompt just before it, recalculates the route if the rider goes off it, and announces arrival.
Directions play in the helmet speaker; the app shows the next turn, distance left and arrival time on the navigation screen.

## Mobile app
Keywords: app, mobile app, application, android, screens, screen, dashboard, history, ride history, contacts, emergency contacts, settings, sms, sos, guardian, parents
The Android app is the control hub. Its screens are login and signup, the dashboard, navigation, ride history, emergency contacts, settings, helmet connection and the voice assistant.
The dashboard shows the helmet connection and battery, and live accident and drowsiness status from Firebase, with warning banners and an emergency SOS screen.
Emergency contacts, such as parents or a brother, are saved with relationship labels, and one is marked primary. In an emergency the app prepares an SMS with the rider's live location for them.
Ride history shows past rides with distance, duration, speed and the safety events during each ride.
