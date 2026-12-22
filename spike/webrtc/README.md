# Prueba local de WebRTC en PICO

Esta prueba usa la escena PICOXR de Unity. Chrome recibe video de una cámara monocular de 960 × 540 y muestra una válvula virtual con un aro verde de referencia a 1,5 m de la pose inicial. El canal de datos `draw` transmite los trazos y responde a un ping. El navegador puede enviar un tono de prueba y, con permiso, voz del micrófono hacia Unity.

## Ejecutar

1. Desde la raíz del repositorio, iniciar `node spike/webrtc/server.mjs`. La señalización escucha en `127.0.0.1:8787`.
2. Compilar Android con Unity 6000.3.25f1 y el método `LinkVr.Editor.LinkVrLocalSetupBuild.BuildWebRtcSpikeAndroid`. El resultado aparece en `unity/Builds/WebRtcSpike/VRLinkPico-WebRtcSpike.apk`.
3. Con el emulador arrancado y seleccionado en ADB, instalar el APK y redirigir el puerto local. Reemplazar `emulator-5554` por el serial informado por `adb devices` cuando corresponda.

   ~~~powershell
   $picoHome = [Environment]::GetEnvironmentVariable('PICO_HOME', 'User')
   $adb = Join-Path $picoHome '6.3\emulator\system-images\platform-tools\adb.exe'
   & $adb -s emulator-5554 reverse tcp:8787 tcp:8787
   pico-cli app install unity/Builds/WebRtcSpike/VRLinkPico-WebRtcSpike.apk --device emulator-5554 --replace
   & $adb -s emulator-5554 shell am start -S -n com.cristiancazon.linkvrpico.spike/com.unity3d.player.UnityPlayerActivity --ez linkvr_spike true
   ~~~

4. Abrir [la página de prueba](http://localhost:8787/) en una instancia de Chrome con un perfil dedicado. En esta PC, los candidatos ICE con mDNS de Chrome agotaron el tiempo de conexión. Los candidatos IP funcionaron con el perfil dedicado. La opción se aplica a esa instancia y la página de prueba corre en localhost. [Configuración de prueba de Chrome](https://developer.chrome.com/docs/web-platform/chrome-flags/)

   ~~~powershell
   $chrome = Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'
   $profile = Join-Path ([System.IO.Path]::GetTempPath()) 'LinkVR-Chrome'
   & $chrome "--user-data-dir=$profile" --no-first-run --no-default-browser-check --disable-features=WebRtcHideLocalIpsWithMdns "--app=http://localhost:8787/"
   ~~~

5. Pulsar **Crear oferta**. Comprobar que ICE conecta, el video avanza y aparece `pong`. Para probar audio web → visor, usar **Enviar tono de prueba**. El log `Remote audio samples reached Unity playback` confirma que Unity recibió muestras de audio.
6. Arrastrar sobre el aro verde. El fotograma se congela al iniciar el gesto y la línea naranja crece sobre la válvula mientras se mantiene presionado el puntero. Al soltar, Unity guarda el trazo y Chrome vuelve al video en vivo. El gesto vence a los diez segundos. Si sale de la cara de la válvula, Unity conserva los tramos que tocan su superficie.
7. Seleccionar **Pantalla** para dibujar una marca magenta que acompaña la vista. El video continúa en vivo durante el gesto. **Deshacer** retira la última marca confirmada y **Borrar todo** elimina las marcas de ambos modos. El modo y los controles de edición se bloquean mientras se dibuja.

El túnel ADB por TCP lleva la señalización HTTP. WebRTC negocia una ruta ICE para los medios y el canal de datos. El APK de prueba habilita HTTP de desarrollo y usa un identificador separado.

## Medir el anclaje

Con el servidor, el emulador y el APK en ejecución, correr la sonda desde la raíz. Chrome abre un perfil de prueba aislado, dibuja sobre los píxeles del aro que recibe en video y guarda capturas y telemetría en `unity/Builds/WebRtcSpike/Anchor/`.

~~~powershell
$env:PICO_HOME = [Environment]::GetEnvironmentVariable('PICO_HOME', 'User')
$env:ADB_PATH = Join-Path $env:PICO_HOME '6.3\emulator\system-images\platform-tools\adb.exe'
$picoEntry = Join-Path (npm.cmd prefix --global) 'node_modules\@picoxr\pico-cli\dist\index.js'
node spike/webrtc/verify-anchor.mjs $picoEntry emulator-5554
~~~

La trayectoria prevista traslada la cabeza 30 cm a la izquierda y la gira 25° a la derecha. El informe guarda la pose que recibió Unity, el error de los puntos sobre la cara de la válvula frente al aro de 17 cm de radio y la deriva de las coordenadas del trazo. La prueba busca el aro y la línea en el video antes y después del movimiento. [Criterio CA-08 del SDD](../../docs/spec.md) · [Mediciones](../../docs/measurements.md)

## Verificar fotogramas y bordes

Con el APK actualizado e instalado, `verify-frames.mjs` relanza la app de desarrollo para cada resolución y lee 300 fotogramas por combinación de resolución y aspecto. Los modos de diagnóstico se limitan a ese APK. `linkvr_frame_diagnostics` añade el contador decimal al video y `linkvr_low_resolution` usa una RenderTexture de 480 × 270 en el emisor.

~~~powershell
node spike/webrtc/verify-frames.mjs $picoEntry emulator-5554
~~~

La sonda guarda `frames-results.json`, el registro de Unity y capturas por condición en `unity/Builds/WebRtcSpike/Frames/`. Comprueba la resolución del flujo WebRTC en Chrome, coteja el código binario con el contador decimal del mismo fotograma, fuerza bandas en la vista y prueba la corrupción de un bit, el vencimiento de pose y el recorte de segmentos al cruzar el borde de la válvula. Fijar `LINKVR_TEST_VISIBLE=1` para abrir Chrome en una ventana visible o `LINKVR_TEST_WIDTH=480` para medir solo la resolución reducida. [Criterio CA-10 del SDD](../../docs/spec.md#6-criterios-de-aceptación)

## Verificar los modos de dibujo y el historial

Lanzar el APK actualizado en el emulador a 960 × 540 con `linkvr_spike=true`. Con el servidor local activo, ejecutar la sonda desde la raíz.

~~~powershell
node spike/webrtc/verify-tools.mjs $picoEntry emulator-5554
~~~

La sonda dibuja en ambos modos, verifica que el video avance durante un gesto de Pantalla y que el modo quede fijo al iniciarlo, mide ambas marcas al mover la cabeza y comprueba el orden de Deshacer y Borrar todo. Guarda `tools-results.json` y capturas de Chrome y PICO en `unity/Builds/WebRtcSpike/Tools/`. Para repetir la prueba con las capturas originales disponibles, pasar una ruta de salida nueva después del serial. [Criterio CA-09 del SDD](../../docs/spec.md#6-criterios-de-aceptación)

## Medir la latencia del dibujo progresivo

Con el APK de desarrollo actualizado e instalado, iniciar el emulador con el diagnóstico de tiempos. Usar el servidor WebRTC local y el ADB de PICO de los pasos anteriores.

~~~powershell
& $env:ADB_PATH -s emulator-5554 reverse tcp:8787 tcp:8787
& $env:ADB_PATH -s emulator-5554 shell am start -S -W -n com.cristiancazon.linkvrpico.spike/com.unity3d.player.UnityPlayerActivity --ez linkvr_spike true --ez linkvr_latency_diagnostics true
node spike/webrtc/verify-latency.mjs emulator-5554
~~~

La sonda realiza treinta gestos por modo y mide por separado el primer punto y el siguiente. Usa el timestamp del evento real en Chrome y detecta los píxeles nuevos en la captura RGB de la pantalla del emulador antes de soltar el puntero. El límite superior incluye la cadencia de captura, el traslado de esos píxeles por ADB y la incertidumbre de sincronización del reloj. El informe también conserva el fin de render de Unity y el retorno visible en el video WebRTC para distinguir esas etapas. `latency-results.json` se guarda en `unity/Builds/WebRtcSpike/Latency/`. Para un piloto breve, fijar `LINKVR_LATENCY_TRIALS=3` y pasar otra ruta de salida después del serial. [Criterio CA-11 del SDD](../../docs/spec.md#6-criterios-de-aceptación) · [Formato RGB de Android](https://android.googlesource.com/platform/frameworks/av/+/19ca2d2486746086020e4df31d119e7258ee83db/cmds/screenrecord/FrameOutput.cpp)

## Medir la latencia y la estabilidad del video

Para CA-04, arrancar el APK con `linkvr_latency_diagnostics=true` como en la sección anterior. La sonda busca el mismo primer punto de Pantalla en la captura RGB de PICO y en el video recibido por Chrome. Durante la prueba oculta la previsualización del puntero para que solo cuenten los píxeles enviados por Unity. El informe acota el instante visible en PICO entre la recepción del gesto en Unity y la llegada del fotograma RGB por ADB. Calcula el p95 de la cota superior con 30 eventos. [Criterio CA-04 del SDD](../../docs/spec.md#6-criterios-de-aceptación)

~~~powershell
$env:LINKVR_TEST_VISIBLE = '1'
$env:LINKVR_VIDEO_WITNESS = '1'
$env:LINKVR_LATENCY_MODE = 'screen'
node spike/webrtc/verify-latency.mjs emulator-5554 unity/Builds/WebRtcSpike/VideoLatency
node spike/webrtc/report-video-latency.mjs
~~~

Para CA-05, iniciar la misma app con los parámetros habituales de captura. La sonda mide una ventana de 120 segundos mientras PICO gira el visor y Chrome está visible. Registra los fotogramas enviados al compositor, los IDs del marcador, la resolución, los FPS por tramos de diez segundos y las pausas de un segundo o más. La captura RGB de CA-04 se cierra antes de esta prueba. [Criterio CA-05 del SDD](../../docs/spec.md#6-criterios-de-aceptación) · [API de fotogramas de video](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback) · [Estadísticas WebRTC](https://www.w3.org/TR/webrtc-stats/)

~~~powershell
& $env:ADB_PATH -s emulator-5554 shell am start -S -W -n com.cristiancazon.linkvrpico.spike/com.unity3d.player.UnityPlayerActivity --ez linkvr_spike true
node spike/webrtc/verify-video-stability.mjs $picoEntry emulator-5554
~~~

Los resultados se guardan en `unity/Builds/WebRtcSpike/VideoLatency/` y `unity/Builds/WebRtcSpike/VideoStability/`.

## Medir la voz de Chrome a PICO

Iniciar el APK con `linkvr_audio_diagnostics` y `linkvr_latency_diagnostics`. Compilar la [sonda de audio de Windows](audio-host/README.md) y elegir el micrófono físico y el altavoz de estímulo por su nombre. La autorización `--grant-mic` se limita al origen local en el perfil temporal de Chrome.

~~~powershell
& $env:ADB_PATH -s emulator-5554 reverse tcp:8787 tcp:8787
& $env:ADB_PATH -s emulator-5554 shell am start -S -W -n com.cristiancazon.linkvrpico.spike/com.unity3d.player.UnityPlayerActivity --ez linkvr_spike true --ez linkvr_latency_diagnostics true --ez linkvr_audio_diagnostics true
$audioHost = 'unity/Builds/WebRtcSpike/AudioHost/AudioHost.dll'
$qemuPid = (Get-Process -Name qemu-system-x86_64).Id
node spike/webrtc/verify-voice.mjs $audioHost $qemuPid --mic Realtek --speaker Altavoces --grant-mic --duration 220 --amplitude 0.42 --min-rms 0.0002
~~~

La sonda emite 30 pulsos acústicos de 1120 Hz. Para cada pulso verifica el audio RTP, los fotogramas presentados en Chrome, los puntos del trazo renderizados en Unity y el estado del indicador de voz. Usa las marcas WASAPI del micrófono y de la salida del proceso QEMU para medir hasta la salida digital del emulador con el mismo reloj QPC. El informe `Voice/voice-results.json` conserva las coincidencias, los pulsos sin confirmar y el p95. Las muestras de audio se analizan en memoria. [Criterio CA-06 del SDD](../../docs/spec.md#6-criterios-de-aceptación) · [Captura de audio por proceso en Windows](https://learn.microsoft.com/en-us/samples/microsoft/windows-classic-samples/applicationloopbackaudio-sample/)

Usar `--pilot 3` para verificar niveles y capturar el indicador en el emulador. `--output` elige un directorio distinto para conservar los resultados de cada corrida. Para probar la configuración de latencia de Unity, añadir `--ez linkvr_low_latency_audio true` al arranque y comprobar los valores efectivos en el registro del APK.

## Aislar la salida de audio del APK

Arrancar con `linkvr_audio_diagnostics=true`, `linkvr_apk_audio_probe=true` y `linkvr_low_latency_audio=true`. Chrome abre video y el canal de dibujo con el micrófono apagado. El APK genera el mismo pulso de 1120 Hz y 180 ms en cada ruta. El verificador sincroniza los relojes de Unity y Windows para acotar el tiempo entre el primer bloque que contiene audio y la salida digital de PICO.

~~~powershell
node spike/webrtc/verify-apk-audio.mjs $audioHost $qemuPid --path unity-dsp
~~~

Reiniciar el APK con los mismos parámetros y añadir `--ez linkvr_android_audiotrack true`. El APK envía el audio decodificado a un `AudioTrack` con modo de baja latencia solicitado y reporta el modo concedido, el dispositivo, los búferes y los underruns. Esta ruta sustituye la salida de Unity para ese audio durante el ensayo. [AudioTrack de Android](https://developer.android.com/reference/android/media/AudioTrack)

~~~powershell
node spike/webrtc/verify-apk-audio.mjs $audioHost $qemuPid --path android-audiotrack
~~~

Los informes se guardan bajo `unity/Builds/WebRtcSpike/ApkAudio/`. Al verificar el micrófono real con la salida nativa, reiniciar sin `linkvr_apk_audio_probe` y añadir `--path android-audiotrack` a `verify-voice.mjs`. El verificador comprueba la ruta efectiva por pulso.

## Verificar una sala en el APK

Abrir el APK sin extras de diagnóstico, levantar el servidor local y mantener la redirección ADB de `tcp:8787`. El APK muestra un código que se puede ingresar en Chrome en `/room` o incluir en una invitación como `/room?code=...`. Abrir el enlace solo rellena el código. El experto elige **Unirse** y el visor controla **Compartir** y **Terminar**.

~~~powershell
node --test spike/webrtc/rooms.test.mjs
~~~

La sonda `verify-room.mjs` recibe el código visible del visor y el número de serie. Abre un perfil temporal de Chrome con candidatos ICE numéricos para el emulador local. `--pre-authorized` comprueba el recorrido con el visor previamente autorizado. `--reconnect` simula 10 segundos sin red en Chrome durante un gesto. `--deny-mic` comprueba que el dibujo siga activo cuando Chrome deniega el permiso. `--end-in-headset` termina desde PICO.

Para manejar el controlador simulado, definir `LINKVR_PICO_ENTRY` con el `dist/index.js` de PICO CLI y pasar `--share-point x,y` y `--end-point x,y`. Tomar ambos puntos del centro de los botones en una captura reciente, en coordenadas normalizadas del visor. El resultado queda en `unity/Builds/WebRtcSpike/RoomAcceptance/room-results.json` o en el directorio indicado por `--output`.
