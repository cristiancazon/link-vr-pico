# Sonda de audio en Windows

Compilar con el SDK .NET 10 desde la raíz del repositorio.

```powershell
$audioHost = 'unity/Builds/WebRtcSpike/AudioHost'
dotnet build spike/webrtc/audio-host/AudioHost.csproj --artifacts-path "$audioHost/artifacts" --output $audioHost
dotnet "$audioHost/AudioHost.dll" --list
dotnet "$audioHost/AudioHost.dll" --list-outputs
dotnet "$audioHost/AudioHost.dll" --levels
```

Elegir el micrófono que use Chrome e indicar el PID del proceso QEMU de PICO. El ayudante lee muestras del micrófono y del audio de ese proceso y sus hijos en Windows. Escribe metadatos JSONL y descarta las muestras tras analizarlas en memoria.

```powershell
dotnet "$audioHost/AudioHost.dll" --pid $qemuPid --mic Realtek --duration 75 --frequency 1120
```

Tras recibir la línea `ready`, reproducir pulsos de 1120 Hz de 150 a 200 ms, separados por más de un segundo con la configuración predeterminada. Una fuente externa reduce la interferencia de la cancelación de eco. Si la fuente es esta PC, se puede enviar un WAV PCM16 a un altavoz elegido desde un proceso aparte.

```powershell
dotnet "$audioHost/AudioHost.dll" --play C:\ruta\pulsos.wav --speaker Realtek
```

El detector requiere tres ventanas consecutivas de 20 ms y marca el inicio de la primera. Las líneas `match` restan las marcas QPC del primer pulso pendiente del micrófono y de la salida de PICO. Cada sesión de prueba debe controlar cuántos pulsos entran y salen. Las líneas `pulse` y `summary` permiten encontrar pérdidas, discontinuidades y lecturas que quedaron bajo el umbral RMS. La salida de PICO medida corresponde a la ruta de audio que Windows recibe del proceso. La audibilidad en el altavoz se comprueba al escuchar o con una medición acústica.

Al automatizar, `--stop-on-stdin` termina la captura y emite `summary` al recibir una línea o el fin de la entrada.

## Medir la salida del APK

Usar `--output-only` para medir pulsos generados por el APK con el micrófono de Windows cerrado. El ayudante captura el audio del proceso indicado y sus hijos. Las líneas `pulse` llevan `stream: "pico"` y `onsetQpc100ns`. Correlacionar esas marcas con el pulso del APK convertido al reloj QPC de Windows. El resumen incluye el número de pulsos, los niveles máximos y los errores de tiempo de esa salida.

```powershell
dotnet "$audioHost/AudioHost.dll" --output-levels
dotnet "$audioHost/AudioHost.dll" --clock
dotnet "$audioHost/AudioHost.dll" --pid $qemuPid --output-only --duration 55 --frequency 1120 --stop-on-stdin
```

`--output-levels` enumera las salidas activas y sus niveles, mute y roles predeterminados. La captura por proceso sigue la mezcla de audio de PICO en Windows, incluso si el proceso usa una salida distinta de la predeterminada.
