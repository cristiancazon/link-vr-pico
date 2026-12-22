# Mediciones de VR Link PICO

## 17 de diciembre de 2026 · Prueba local de WebRTC

**Entorno** · PICO Emulator 6.3.1 (`link-vr`), APK Android ARM64 de desarrollo, Unity 6000.3.25f1, WebRTC 3.0.0 y Chrome de escritorio en la misma PC. El APK transmitió una `RenderTexture` monocular con Vulkan. La señalización usó HTTP en localhost a través de `adb reverse`. [Cómo ejecutar la prueba](../spike/webrtc/README.md)

| Comprobación | Resultado observado |
| --- | --- |
| Señalización en el primer intento, con Chrome predeterminado el 16 de diciembre | La oferta y la respuesta llegaron. ICE pasó a `failed` tras intercambiar candidatos de Chrome con mDNS. |
| Ruta de medios en la repetición | ICE quedó conectado en un perfil aislado de Chrome con candidatos IP. El par seleccionado fue `host ↔ prflx` por UDP. |
| Video de PICO a Chrome | **960 × 540**. Entre dos muestras, Chrome pasó de **30 a 134** fotogramas decodificados y de **31 a 144** presentados. |
| Canal de datos | Chrome registró `pong`. El APK registró `Draw ping received and pong sent`. |
| Audio de Chrome a Unity | Chrome envió un tono sintético de 1 s. El APK registró `Remote audio samples reached Unity playback`. El micrófono quedó apagado en esta prueba. |

**Evidencia local** en `unity/Builds/WebRtcSpike/` · `chrome-numeric-2026-12-17.json` contiene las muestras de Chrome, `pico-webrtc-2026-12-17.log` los eventos del APK y `chrome-webrtc.png` la captura del navegador.

**Alcance verificado** · Los resultados respaldan WebRTC como candidato para video, audio unidireccional y DataChannel en este emulador. Quedan pendientes Chrome con los ajustes habituales, la voz con micrófono, la sincronización de fotograma y pose, el trazo anclado y los criterios de latencia y estabilidad del SDD.

## 18 de diciembre de 2026 · Primer trazo anclado

En PICO Emulator 6.3.1 (`link-vr`), una sesión automatizada de Chrome en modo headless con un perfil aislado trazó el aro verde de una válvula virtual de radio 17 cm a partir del video WebRTC de 960 × 540. Unity aceptó los 37 puntos del fotograma 63, recuperó la pose y proyección de ese cuadro y ancló el trazo a la cara de la válvula. [Repetir la prueba](../spike/webrtc/README.md#medir-el-anclaje)

| Comprobación | Resultado observado |
| --- | --- |
| Distancia inicial de la cámara al centro del aro | 1,500 m |
| Movimiento de cabeza en PICO Emulator, confirmado en Unity | 30 cm hacia la izquierda y 25° de giro hacia la derecha |
| Error máximo de los puntos respecto al aro sobre la cara de la válvula | **0,74 cm** al dibujar, durante el movimiento y en la pose final |
| Deriva del trazo en coordenadas de mundo | **0,00 cm** en 41 muestras, 8 de ellas en poses intermedias |
| Comprobación visual | El aro se desplazó 49,5 px en el video y el trazo siguió visible alrededor de todo el aro. La captura directa del emulador confirma la alineación en la pose final. |

El error se mide en la cara de la válvula. Unity dibuja la línea 0,8 cm por delante de esa cara para evitar que se solape con la superficie al renderizar. La traslación lateral dejó la cámara a 1,53 m del centro del aro y el emulador recuperó su pose inicial al terminar. El resultado cumple el límite de 3 cm del criterio CA-08 para esta válvula virtual y esta trayectoria emulada. La prueba con una válvula física requiere una medición en el visor. [Criterio CA-08](spec.md#6-criterios-de-aceptación)

La evidencia local está en `unity/Builds/WebRtcSpike/Anchor/`. `anchor-results.json` contiene la telemetría, `anchor-drawing.png` muestra el gesto en Chrome, `anchor-before.png` y `anchor-after.png` muestran el video antes y después, y `anchor-emulator-after.png` muestra la vista directa del emulador en la pose final.

## 18 de diciembre de 2026 · Fotogramas y bordes

PICO Emulator 6.3.1 y Chrome en una ventana dedicada. Se cotejó el marcador binario de cada fotograma presentado con el contador decimal de la misma imagen y el registro de Unity durante un giro de cabeza de 15°. Chrome confirmó la resolución de cada flujo WebRTC en sus estadísticas de recepción. El aro de calibración estaba a 1,50 m. [Repetir la prueba](../spike/webrtc/README.md#verificar-fotogramas-y-bordes)

| Flujo WebRTC | Área de dibujo | IDs correctos | Error máximo del trazo sobre el aro |
| --- | --- | --- | --- |
| 960 × 540 | Sin bandas | 300/300 | 0,24 cm |
| 960 × 540 | Bandas superior e inferior | 300/300 | 0,95 cm |
| 480 × 270 | Sin bandas | 300/300 | 0,60 cm |
| 480 × 270 | Bandas laterales | 300/300 | 0,60 cm |

Los 1.200 IDs coincidieron con Unity. Las pulsaciones sobre las bandas y la franja del marcador quedaron fuera del área de dibujo. En ambas resoluciones, Chrome rechazó un marcador con un bit alterado y Unity rechazó una pose vencida y un trazo totalmente fuera del collider. Cuando el trazo salió de la superficie y volvió a entrar, Unity conservó dos segmentos de tres puntos. Los trazos sobre el aro mantuvieron sus coordenadas de mundo durante el movimiento.

El mismo APK pasó la repetición de CA-08 con Chrome automatizado en modo headless y el perfil habitual de captura de 960 × 540. A 1,50 m, con un desplazamiento de 30 cm y un giro de 25°, el error máximo fue de 1,58 cm y la deriva de 0,00 cm en 38 muestras. El informe y las capturas quedaron en `AnchorFrames/`.

El prototipo usa un ID de 16 bits y selecciona la resolución al iniciar la app. El protocolo final requiere validar IDs de 32 bits, el cambio de resolución durante un gesto y la sesión reanudable. [Contrato espacial del SDD](spec.md#5-contrato-espacial-y-de-anotaciones)

**Evidencia local** en `unity/Builds/WebRtcSpike/` · `frames-acceptance-2026-12-18.json` resume los cuatro resultados. `Frames/` guarda la corrida de 960 × 540 y `Frames480/` la repetición completa de 480 × 270. Cada carpeta incluye capturas, lecturas por fotograma y registro de Unity. El APK `VRLinkPico-WebRtcFrames.apk`, de 97.602.922 bytes, pasó la verificación de firma v2. SHA-256 `39DA762D0DBE0BE54D3F44C8B54807ECDA080A7D52913AC91A8BB93D991966CD`.

## 18 de diciembre de 2026 · Modos de dibujo e historial

En PICO Emulator 6.3.1, Chrome automatizado en modo headless dibujó una marca naranja sobre el aro de la válvula y una marca magenta en el plano de Pantalla, a 2 m de la cámara. El emulador confirmó 30 cm de traslación a la izquierda y 25° de giro a la derecha. [Repetir la prueba](../spike/webrtc/README.md#verificar-los-modos-de-dibujo-y-el-historial)

| Comprobación | Resultado observado |
| --- | --- |
| Modo Pantalla | La máxima variación de los bordes de la marca fue de 1 px en el video de 960 × 540 y de 0 px en las capturas directas de 2160 × 2158. La válvula se desplazó 50,5 px en el video y 322 px en la vista del emulador. |
| Modo Anclado | El trazo acompañó a la válvula. A 1,50 m de distancia inicial, su error máximo fue de 0,95 cm y la deriva en coordenadas de mundo fue de 0,00 cm. |
| Gesto activo | El video siguió avanzando en Pantalla. El gesto de Anclado conservó el fotograma congelado. El selector de modo y los controles de edición quedaron bloqueados durante ambos gestos. |
| Deshacer | En el orden Anclado → Pantalla quitó primero Pantalla. En el orden Pantalla → Anclado quitó primero Anclado. Cada operación mantuvo la marca anterior visible. |
| Borrar todo | Ambas marcas desaparecieron del video y Unity confirmó cero trazos. Se pudo volver a dibujar y borrar en la misma sesión. |

**Evidencia local** en `unity/Builds/WebRtcSpike/ToolsHeadless/` · `tools-results.json` contiene las posiciones, los IDs de trazo y las confirmaciones. La carpeta incluye capturas antes y después del movimiento en Chrome y en el emulador, además del video sin marcas tras Borrar todo. El APK `VRLinkPico-WebRtcTools.apk`, de 97.611.013 bytes, pasó la verificación de firma v2. SHA-256 `30D620DFDC63EE5BEBD23D782FBF8FDB133CB8F4E33DB1D8688127476997EECC`.

## 19 de diciembre de 2026 · Latencia del dibujo progresivo

Chrome en una ventana visible y PICO Emulator 6.3.1 en la misma PC, con video WebRTC de 960 × 540 y DataChannel. Se hicieron 30 gestos por modo, cada uno con un primer punto y un punto posterior medidos antes de soltar. Chrome envía el primer punto al presionar. Los puntos siguientes se agrupan en intervalos de 24 ms y Unity los agrega al trazo provisional. Al soltar, confirma el trazo en el historial. [Repetir la medición](../spike/webrtc/README.md#medir-la-latencia-del-dibujo-progresivo)

| Modo y fase | Eventos medidos | p95 hasta píxeles del emulador | p95 hasta el retorno del video a Chrome |
| --- | --- | --- | --- |
| Anclado · Primer punto | 30/30 | **162,3 ms** | 257,9 ms |
| Anclado · Punto posterior | 30/30 | **198,1 ms** | 286,9 ms |
| Pantalla · Primer punto | 30/30 | **140,2 ms** | 271,1 ms |
| Pantalla · Punto posterior | 30/30 | **195,6 ms** | 294,6 ms |

Los cuatro p95 nativos cumplen el umbral local de 300 ms de CA-11. Una de las 120 observaciones superó los 300 ms y alcanzó 308,4 ms. Se contó desde el timestamp del evento de puntero en Chrome hasta la recepción del primer fotograma nativo con los píxeles nuevos. La cota superior incluye la captura RGB de 192 × 192, la transferencia por ADB y la incertidumbre del reloj. La muestra nativa tuvo 3.525 fotogramas, con una separación mediana de 18,1 ms y p95 de 35,2 ms. El identificador del render de Unity se cotejó con el del video de retorno en Chrome. [Criterio CA-11](spec.md#6-criterios-de-aceptación)

El APK progresivo pasó la repetición de CA-08. A 1,50 m, con 30 cm de traslación y 25° de giro, el error máximo del trazo anclado fue de 2,08 cm y la deriva de 0,00 cm en 40 muestras. El informe y las capturas quedaron en `AnchorLatency/`.

**Evidencia local** en `unity/Builds/WebRtcSpike/Latency/` · `latency-results.json` guarda las 120 lecturas, los intervalos de reloj y los IDs de fotograma. Los PNG nombrados `emulator-before-release` muestran las marcas visibles en el emulador con el puntero todavía presionado. El APK `VRLinkPico-WebRtcLatency.apk`, de 97.619.997 bytes, pasó la verificación de firma v2. SHA-256 `1D883452C07AF68470C864D79127798AF355AB997FD437EEF01CFE70116E800F`.

## 19 de diciembre de 2026 · Latencia y estabilidad del video

PICO Emulator 6.3.1 con el APK de CA-11 y Chrome 159.0.8154.108 en primer plano. La PC local tiene un Intel Core i7-11600H, 12 procesadores lógicos, 32 GiB de RAM y Windows build 26300. Chrome recibió VP8 a 960 × 540 con candidatos ICE `host ↔ prflx` por UDP. [Repetir ambas pruebas](../spike/webrtc/README.md#medir-la-latencia-y-la-estabilidad-del-video)

**CA-04 · Latencia del video.** Se cotejaron 30 primeros puntos de Pantalla, visibles en la captura RGB de PICO y en el video recibido por Chrome. Se ocultó la previsualización local del puntero. La recepción del gesto en Unity y la llegada de los píxeles por ADB acotan el instante del cambio en el emulador. El p95 de emulador a Chrome quedó acotado entre **128,8 y 217,7 ms** para ese estímulo. La mayor cota superior individual fue de 234,1 ms. El p95 cumple el objetivo local de **500 ms**. [Criterio CA-04](spec.md#6-criterios-de-aceptación)

**CA-05 · Estabilidad del video.** El movimiento del emulador se confirmó en los 12 tramos de diez segundos y la pose se restauró al finalizar. [Criterio CA-05](spec.md#6-criterios-de-aceptación)

| Comprobación | Resultado observado |
| --- | --- |
| Duración con movimiento | 120,000 s |
| Resolución de los fotogramas observados | 960 × 540 |
| Fotogramas presentados en Chrome | 4.854 |
| FPS efectivos | **40,45** de promedio y **35,6** en el tramo de diez segundos más lento |
| Pausas de un segundo o más | **0** |
| Mayor separación entre presentaciones observadas | 316,8 ms |
| Cambios del marcador de captura | 460/460 muestras válidas y distintas. Mayor separación de 350,2 ms entre muestras frescas. |

El contador de Chrome registró 4.854 presentaciones y la sonda recibió 4.075 callbacks. La separación se calculó entre callbacks observados, incluidos los extremos de la ventana. Entre las dos lecturas de estadísticas WebRTC que enmarcaron la prueba, `freezeCount` subió en uno. Ese contador usa el umbral adaptativo de WebRTC. El criterio del SDD usa un segundo. [Presentación de cuadros en Chrome](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback) · [Contador de congelaciones WebRTC](https://www.w3.org/TR/webrtc-stats/#dom-rtcinboundrtpstreamstats-freezecount)

**Evidencia local** en `unity/Builds/WebRtcSpike/` · `VideoLatency/video-latency.json` conserva los 30 intervalos y sus IDs. `VideoStability/video-stability.json` conserva los tiempos de presentación, las estadísticas, el movimiento y la restauración de la pose. `VideoStability/video-after-120s.png` muestra la sesión de Chrome al final de la medición.

## 20 de diciembre de 2026 · Voz del experto

**CA-06 · Prueba local.** Se autorizó el micrófono físico Realtek en Chrome con cancelación de eco, supresión de ruido y ganancia automática activas. Los altavoces Realtek emitieron pulsos de 1120 Hz mientras Chrome recibía el video de PICO a 960 × 540 y enviaba trazos progresivos en modo Pantalla. Se midió la diferencia entre la entrada física y la salida digital del proceso del emulador con timestamps WASAPI en el mismo reloj QPC. Unity registró el audio recibido en su DSP y el estado de su indicador «Voz del experto». [Cómo repetir la prueba](../spike/webrtc/README.md#medir-la-voz-de-chrome-a-pico) · [Criterio CA-06](spec.md#6-criterios-de-aceptación)

| Corrida | Pulsos intentados | Coincidencias de audio | Pulsos con todas las comprobaciones | p95 de coincidencias |
| --- | ---: | ---: | ---: | ---: |
| Piloto inicial | 3 | 3 | 1 | 633,7 ms |
| Configuración inicial | 30 | 28 | 25 | **539,8 ms** |
| Búfer de 256 muestras a 48 kHz | 30 | 27 | 27 | **498,6 ms** |
| Configuración inicial tras cinco pulsos de calentamiento | 30 | 26 | 25 | **411,3 ms** |

El piloto mostró el indicador de voz junto a un trazo activo y su regreso a inactivo al final. Los dos extremos WASAPI registraron cero errores de timestamp y el detector tuvo una resolución de 20 ms. Al recalcular la primera corrida exigiendo una coincidencia dominante en cada extremo, se obtuvieron 27 coincidencias y un **p95 de 499,8 ms**. La corrida inicial excedió el objetivo WebRTC de **400 ms** con ambas formas de emparejar las señales.

Unity confirmó 512 muestras por búfer a 24 kHz con la configuración inicial y 256 a 48 kHz con el ajuste experimental. En ambos casos usó cuatro búferes. Android reportó 175,4 ms para la pista de salida inicial y 139,9 ms con el ajuste. La pista siguió sin el indicador de vía rápida. Con el ajuste, la mediana desde la detección en el DSP de Unity hasta la salida WASAPI de PICO quedó entre **313,9 y 332,3 ms**. Ese intervalo incluye la salida de Android, el emulador y Windows. [Búfer DSP de Unity](https://docs.unity.com/en-us/engine/6000.3/script-reference/unityengine/audioconfiguration/dspbuffersize) · [Marcas de tiempo de WASAPI](https://learn.microsoft.com/en-us/windows/win32/api/audioclient/nf-audioclient-iaudiocaptureclient-getbuffer)

CA-06 sigue pendiente. La corrida estabilizada tuvo el menor p95 observado y quedaron cinco intentos sin todas las comprobaciones. Los cinco pulsos de calentamiento se registraron aparte. Un control posterior con dos pulsos verificó que «Voz del experto» volvió a inactivo después de apagar el micrófono desde Chrome. El siguiente ensayo aislará la salida Android/PICO con un pulso generado en Unity y comprobará si una ruta de baja latencia reduce el tramo posterior al DSP.

**Evidencia local** en `unity/Builds/WebRtcSpike/` · `VoiceBadge/voice-badge.png` muestra el indicador del APK actual y `VoiceMute/voice-results.json` registra el apagado. `VoiceBaseline/`, `VoiceTuned/` y `VoiceSteady/` conservan los tiempos de las tres corridas. Los APK pasaron la verificación de firma v2. SHA-256 de `VRLinkPico-WebRtcVoice.apk` `217EC103958BE5981961B3973916B4FB4D72F2AE5C53522DB1DEB1FAD236FB39`. SHA-256 de `VRLinkPico-WebRtcVoiceTuned.apk` `7EDB804C57A31B69C0A236302BDC160B4F3A5CC9304AEB2BBE348CA0DB0CDA7B`.

## 21 de diciembre de 2026 · Salida de audio aislada del APK

El APK instalado generó 15 pulsos de 1120 Hz y 180 ms por ruta dentro del mismo callback que recibe el audio decodificado. Chrome mostró el video en vivo con el micrófono apagado. La salida digital del proceso PICO se leyó con WASAPI y cada pulso coincidió una vez. Ambas rutas usaron Unity a 48 kHz con búfer DSP de 256 muestras. Los intervalos corresponden al margen de sincronización de los relojes. El detector WASAPI usa ventanas de 20 ms. [Repetir la prueba](../spike/webrtc/README.md#aislar-la-salida-de-audio-del-apk)

| Salida solicitada | Pulsos confirmados | Mediana central | p95 central | Intervalo p95 |
| --- | ---: | ---: | ---: | ---: |
| Unity AudioSource | 15/15 | 241,2 ms | 252,9 ms | 245,7–260,1 ms |
| Android AudioTrack | 15/15 | 214,1 ms | 229,6 ms | 221,3–237,9 ms |

Android concedió `performanceMode=0` a AudioTrack. El búfer inicial de 960 muestras quedó por debajo del bloque de salida del destino, de 1152 muestras. La ruta registró underruns y descartes de la cola de audio. El resultado aísla el tramo de salida, y CA-06 sigue requiriendo los 30 pulsos desde el micrófono con continuidad de audio, video y dibujo.

**Evidencia local** en `unity/Builds/WebRtcSpike/ApkAudio/` · `unity-dsp/` y `AudioTrackVerified/` guardan los tiempos. El APK `VRLinkPico-WebRtcVoiceNative.apk` pasó firma v2. SHA-256 `5FF55A9E4D865D33216BA4B7B3D526BA57220DD35805D64EB9376C3EF92194CA`.

## 22 de diciembre de 2026 · Sala local en PICO y Chrome

Se instaló `VRLinkPico-LocalMvp.apk` en PICO Emulator 6.3.1. La entrada normal de la app creó una sala y mostró su código. Chrome abrió la invitación por URL y un segundo intento recibió `409 room_occupied`. Antes de la autorización, Chrome mostró la espera y mantuvo el video y el canal de dibujo inactivos. Unity confirmó **Compartir** mediante el controlador simulado de PICO. [Cómo ejecutar el flujo](../README.md#abrir-una-sala-en-local)

| Comprobación | Resultado observado |
| --- | --- |
| Ingreso con el visor previamente autorizado | **8,78 s** desde el gesto de ingreso hasta comprobar cinco fotogramas y el canal de dibujo, en localhost. Queda medir el primer fotograma identificable en la LAN de referencia de CA-01. |
| Video y dibujo simultáneos | **960 × 540**, con un trazo confirmado por Unity. |
| Micrófono de Chrome denegado | Chrome explicó la falta de acceso y mantuvo video y dibujo. Quedan el bloqueo de reproducción y la falta de audio de retorno de CA-15. |
| Reconexión | Tras **10 s** sin red simulada en Chrome, video y dibujo regresaron en **1,11 s** desde la restauración. La nueva conexión conservó el trazo confirmado y descartó el gesto en curso. Queda verificar la restauración del audio activo. |
| Cierre desde el visor | Unity confirmó el cierre y Chrome retiró el video, el canal de dibujo y la sala. |
| Servidor de salas | **8/8** pruebas automatizadas. Incluyen el vencimiento de códigos, la disputa por el cupo, la recuperación y 20 salas simultáneas con 40 participantes simulados. |

**Evidencia local** en `unity/Builds/WebRtcSpike/` · `RoomAcceptance/room-results.json` documenta la espera sin medios. `RoomConnection/room-results.json` guarda el recorrido completo y `RoomConnection/chrome-connected.png` muestra el primer trazo confirmado. El APK pasó firma v2. SHA-256 `D168D0B0D2A648E7F297EAE249DAAD2AD54D648B98D297E1A0F15523E35D35DB`.

### Continuidad y latencia del AudioTrack corregido

El mismo APK usó un búfer de 2304 fotogramas y una precarga de 1152 a 48 kHz. Android mantuvo `performanceMode=0`. Durante un piloto de unos 24 s, el escritor registró cero underruns y cero fotogramas descartados. La corrida completa con micrófono físico Realtek, video y dibujo tuvo 30 intentos después de cinco pulsos de calentamiento. Se emparejaron 13 intentos y 10 cumplieron todas las comprobaciones. El p95 de esos 10 fue **976,0 ms**. En la sesión, AudioTrack registró 18 underruns y 6976 fotogramas descartados frente a más de 7,4 millones escritos.

Con el micrófono apagado, los **15/15 pulsos internos** detectados en la salida digital de PICO dieron un **p95 central de 253,7 ms**, con intervalo de reloj de **237,1–270,3 ms**. Se registraron un underrun y 256 fotogramas descartados en esa sesión. El tramo aislado ayuda a localizar demoras, mientras que la medición de aceptación abarca desde el micrófono hasta la salida de PICO.

CA-06 sigue pendiente. El p95 del subconjunto superó 400 ms y la referencia acústica fue ambigua en varios intentos. Los informes se conservan en `unity/Builds/WebRtcSpike/VoiceNativeMvpFinal/` y `unity/Builds/WebRtcSpike/ApkAudio/AudioTrackMvp/`, junto con los contadores de AudioTrack.
