# VR Link PICO · Especificación y diseño técnico

**Versión** v0.3 · **Fecha** 16 de diciembre de 2026 · **Estado** lista para la prueba técnica local  
**Proyecto** Link VR · **Destino de aceptación** APK Unity en el emulador oficial de PICO OS 6 y cliente web en Chrome de escritorio  
**Concurso** Build with AI – PICO Space Program · Track Unity · Cierre oficial el 1 de febrero de 2027 a las 17:00 de Buenos Aires (12:00 PST). [Reglas oficiales](https://pico-space-program.devpost.com/rules)

## 1. Visión y alcance

Link VR permite que una persona guíe a otra dentro de una escena XR. El usuario del visor comparte la vista de la app y el experto entra con un código desde el navegador. El experto puede hablar y dibujar sobre la imagen. La marca anclada se mantiene en la escena 3D aunque el usuario gire o desplace la cabeza.

**Demo de aceptación.** Una persona inspecciona una máquina virtual estática. El experto dibuja un círculo sobre la válvula correcta, el usuario mira alrededor y la marca sigue sobre la válvula. A continuación, el experto muestra una marca en modo pantalla para guiar la mirada y la borra.

| Incluido en el MVP | Fase posterior |
| --- | --- |
| Un visor y un experto por sala. Web en Chrome de escritorio. | Safari, móvil y soporte para más participantes. |
| Captura monocular de la propia escena, video en vivo y voz web → visor en el perfil de entrega. Voz visor → web si el perfil usa audio WebRTC y el micrófono del emulador funciona. | Passthrough, captura de otras apps, grabación y análisis de escenas físicas. |
| Trazo a mano alzada con un estilo legible, modo anclado y modo pantalla, deshacer y borrar todo. | Paleta, selector de grosor, borrador parcial y anclaje a objetos móviles. |
| Panel espacial, controles básicos, estados y recuperación de red. | Hand tracking como mecanismo principal, ventanas múltiples, cuentas y chat persistente. |

La reproducción 360° sincronizada, el kiosco, un launcher Kotlin, el monitoreo de flota y el descubrimiento LAN pertenecen a la propuesta de aula del PDF. El MVP usa una escena XR y una web accesible por URL. La IA integrada durante la sesión se evalúa después de cerrar el núcleo. El uso de agentes y PICO CLI durante el desarrollo se registra desde la primera prueba.

## 2. Experiencia y requisitos

### 2.1 Sesión y estados

1. El APK crea una sala de espera. Un panel espacial muestra el código, el estado y **Compartir**. El usuario habilita la transmisión mediante ese control. La cámara y el micrófono permanecen inactivos mientras la sala está a la espera de autorización y de un participante.
2. El experto abre la URL, ingresa el código o usa un enlace de invitación y pulsa **Unirse**. Si todavía falta la acción del visor, la web muestra **Esperando al visor**. El gesto de entrada también permite preparar la reproducción y pedir permiso de audio. Si el navegador bloquea el audio, se ofrece **Activar audio**.
3. La interfaz pasa por **Esperando**, **Conectando**, **Conectado**, **Reconectando**, **Sesión terminada** o **Error**. **Conectado** requiere que la web presente un primer fotograma identificable y que el canal de dibujo esté listo. La capacidad y los permisos de voz se muestran por separado.
4. El visor mantiene un indicador visible de **Compartiendo**, un control de micrófono si está disponible y **Terminar sesión** accesible. Si un participante termina voluntariamente, ambos clientes salen de la sesión y se limpian los trazos.

| ID | Requisito | Verificación |
| --- | --- | --- |
| RF-01 | Crear una sala desde Unity y mostrar un código de seis caracteres en un panel legible. | CA-01, CA-13 |
| RF-02 | Unirse desde la web por código o enlace, con errores legibles. | CA-01, CA-02 |
| RF-03 | Mostrar los estados del flujo y el indicador de transmisión activa. | CA-01, CA-14 |
| RF-04 | Admitir un visor y un experto por sala. Reservar el cupo de forma atómica. | CA-12 |
| RF-05 | Recuperar automáticamente una caída transitoria con una ventana de 30 s. | CA-03 |
| RF-06 | Vencer el código de entrada a los 15 min si nadie ocupa el cupo. El latido controla presencia. | CA-02, CA-03 |
| RF-07 | Habilitar el envío de medios mediante una acción en el visor y permitir terminar la sesión en ambos extremos. | CA-14 |

### 2.2 Video y voz

| ID | Requisito | Verificación |
| --- | --- | --- |
| RF-10 | Compartir una cámara monocular alineada a la cabeza, dedicada a la escena de la app. Incluir la máquina y los trazos. Excluir de la captura el panel de sesión y el código. | CA-04, CA-08, CA-13 |
| RF-11 | Mostrar el video en el área disponible sin deformar la relación de aspecto efectiva. El dibujo opera sobre la imagen útil. | CA-08, CA-10 |
| RF-12 | Apuntar a 720p/30 fps en WebRTC. Priorizar un preset de menor resolución si hace falta. Validar durante dos minutos un mínimo inicial de 540p/20 fps con video WebRTC o de 540p/10 fps con JPEG. | CA-04, CA-05 |
| RF-13 | Asociar cada fotograma capturado a un ID y a la pose y proyección del mismo render. | CA-08, CA-10 |
| RF-20 | Reproducir en el visor la voz del experto en el perfil de entrega cuando Chrome concede el micrófono. Usar WebRTC si supera la prueba de audio y **Mantener para hablar** con PCM por WebSocket como respaldo. Habilitar retorno si se usa audio WebRTC y el emulador captura voz utilizable. | CA-06, CA-07 |
| RF-21 | Controlar el micrófono desde la web y mostrar en el visor cuándo se detecta voz remota. Ofrecer control local cuando el visor permita captura. | CA-07, CA-15 |
| RF-22 | Mantener video y dibujo con permisos de micrófono denegados o con retorno no disponible. Indicar la limitación y ofrecer reintentar cuando corresponda. | CA-15 |

Solicitar cancelación de eco y supresión de ruido a Chrome cuando estén disponibles. Verificar los permisos de Android y hacer una prueba de voz capturada y reproducida. La lista de dispositivos se registra como diagnóstico. [Acceso al micrófono en navegador](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia)

### 2.3 Dibujo y experiencia espacial

| ID | Requisito | Verificación |
| --- | --- | --- |
| RF-30 | Dibujar con puntero sobre el video y mostrar una previsualización durante el gesto. Usar un estilo de trazo legible. | CA-09, CA-11 |
| RF-31 | Seleccionar **Anclado** o **Pantalla** entre trazos. El modo queda fijado al inicio del gesto. | CA-09 |
| RF-32 | Proyectar el gesto anclado con la pose y proyección del fotograma congelado y guardar el resultado en coordenadas del mundo de Unity. | CA-08, CA-10 |
| RF-33 | Dibujar el modo pantalla sobre un plano a 2 m en coordenadas de la cámara, manteniendo el trazo relativo a la vista. | CA-09 |
| RF-34 | Cortar el segmento al perder el collider. Si todo el gesto queda fuera de la geometría, descartarlo y avisar. La demo dispone de una superficie de respaldo detrás de la válvula. | CA-10 |
| RF-35 | Deshacer el último trazo confirmado y borrar todos los trazos. | CA-09 |
| RF-36 | Mostrar el primer punto y los puntos posteriores con respuesta interactiva según el perfil. | CA-11 |
| RF-37 | Mantener los trazos confirmados de la misma sala durante una recuperación. Descartar el gesto incompleto y limpiar todas las anotaciones al cerrar la sala. | CA-03, CA-14 |
| RF-40 | Mostrar un panel espacial estable, con código grande y mensajes accionables. La escena usa una máquina virtual con colliders y puntos de calibración. | CA-08, CA-13 |

La interacción de referencia usa teclado o control simulado, según el modo que pase la prueba del emulador. La confirmación visual de conexión y primer trazo forma parte de la demo. Los sonidos y la reubicación del panel son pulido posterior al núcleo.

### 2.4 Requisitos no funcionales

| ID | Requisito | Verificación |
| --- | --- | --- |
| RNF-01 | Al publicar, servir web y WebSockets por HTTPS/WSS. Usar el perfil local de desarrollo antes del dominio. Los medios WebRTC y el DataChannel van cifrados también al usar TURN. | CA-16, CA-18 |
| RNF-02 | Sin persistencia de audio, video ni trazos. El servidor gestiona salas y señalización. Para los canales de respaldo, reenvía los mensajes en memoria. | CA-16, revisión del servidor |
| RNF-03 | Emitir credenciales TURN temporales a participantes autorizados. Validar rol, tamaño y frecuencia de los mensajes. Limitar intentos de ingreso y mantener códigos y tokens fuera de logs. | CA-02, CA-12, CA-16 |
| RNF-04 | Probar 20 salas de señalización simultáneas. Medir por separado la concurrencia y el consumo de TURN o del relay de medios con el perfil elegido. | CA-17 |
| RNF-05 | Registrar versión de Chrome de escritorio, host, Unity, PICO SDK, emulador, ABI y API gráfica de la combinación probada. | CA-13, CA-18 |
| RNF-06 | Permitir instalar y probar el APK final siguiendo el README. Fijar las versiones y describir el build reproducible. | CA-18 |

El cifrado de WebRTC se aplica al tráfico entre los clientes. Si se activa un canal de respaldo en el despliegue público, el relay recibe los mensajes de ese canal para reenviarlos, con TLS en cada enlace. [Arquitectura de seguridad de WebRTC](https://datatracker.ietf.org/doc/html/rfc8827)

## 3. Arquitectura y reutilización

~~~text
APK Unity en PICO OS 6        Servidor de enlace          Chrome de escritorio
  Cámara, pose y escena  <---- WebSocket · salas ---->  Código, video y dibujo
  Voz y trazos           <==== WebRTC · directo/TURN ==> Voz y DataChannel

Respaldo: video JPEG del APK → WebSocket de video → relay → Chrome
          voz PCM de Chrome → WebSocket de audio → relay → APK
          dibujo de respaldo → WebSocket de control autenticado
~~~

| Componente | Diseño inicial |
| --- | --- |
| Cliente Unity | PICO Unity SDK para OS 6. Escena inmersiva con modo PICO XR como punto de partida. El APK integra sesión, captura, pose, trazos y audio. Unity OpenXR es una alternativa si la matriz de la prueba favorece ese modo. |
| Captura | Cámara secundaria no estereoscópica con una `RenderTexture`. Guardar la pose y proyección con las que realmente se renderizó cada imagen. |
| Web | HTML, CSS y TypeScript o JavaScript con Vite. Elemento de video para WebRTC, superficie de presentación para JPEG y capa de puntero para dibujar. |
| Servidor | Node.js 24 LTS, TypeScript y `ws`. Servir la web, señalización, credenciales TURN y `GET /health`. Una instancia activa con salas en memoria para el MVP. |
| Infraestructura | Primero, servidor y Chrome en la PC con el APK en el emulador. Después, dominio estable con HTTPS/WSS, TURN si el perfil usa WebRTC y relay autenticado para los canales de respaldo activos. |

### 3.1 Entornos

1. **Local.** Levantar servidor y web en la PC. Abrir Chrome en `http://localhost:<puerto>` y conceder micrófono para la prueba de voz. Desde el APK, comprobar el HTTP y el WebSocket del host. Probar `10.0.2.2` como alias del host del AVD y registrar la ruta válida para ese emulador. Si hace falta transporte local sin TLS, limitarlo al perfil de desarrollo. Probar sala por código, video, voz y anclaje con el APK instalado. [Contextos seguros en Chrome y otros navegadores](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Secure_Contexts) · [Acceso al host desde Android Emulator](https://developer.android.com/develop/ui/views/layout/webapps/access-local-server)
2. **Público.** Tras el flujo local, configurar el endpoint de release con el dominio y TLS válido. Repetir las pruebas desde otra red, confirmar el relevo TURN si queda algún canal WebRTC y medir también con el relay WebSocket si se usa. Las direcciones y excepciones locales son del build de desarrollo. [Configuración de red de Android](https://developer.android.com/privacy-and-security/security-config)

### 3.2 Referencias y toolchain

**Referencias adaptadas del PDF**

| Referencia | Uso en Link VR |
| --- | --- |
| PICO Unity SDK, plantillas y PICO CLI | Crear la escena XR, instalar el APK en el emulador, revisar logs y grabar su ejecución para la entrega. [SDK](https://github.com/Pico-Developer/PICO-Unity-SDK) · [Plantillas](https://github.com/Pico-Developer/PICO-Unity-Project-Templates) · [CLI y emulador](https://developer.picoxr.com/document/pico-cli/emulator-guide/) |
| `jamestel/WebsocketPlayer` | Referencia conceptual de cámara Unity → navegador para el Plan B. Su servidor local, su licencia GPL-3.0 y su hoja de ruta de voz requieren una evaluación aparte si se propone reutilizar código. El diseño inicial usa un relay propio. [Repositorio](https://github.com/jamestel/WebsocketPlayer) |
| `scrcpy`, `ws-scrcpy` y screencast | Referencias de monitoreo y diagnóstico. La prueba de jueces usa el APK, la sala y la URL pública. La captura operativa se origina en Unity para conservar la relación fotograma–pose. [scrcpy](https://github.com/Genymobile/scrcpy) · [ws-scrcpy](https://github.com/NetrisTV/ws-scrcpy) · [Captura de PICO](https://developer.picoxr.com/document/pico-unity-quickstart/quick-tools/) |

**Punto de partida para el transporte.** Probar primero Unity **6000.3.25f1**, la versión indicada por la [plantilla oficial PICOXR](https://github.com/Pico-Developer/PICO-Unity-Project-Templates#unity-version). Coincide con la rama 6000.3 que documenta [WebRTC 3.0](https://docs.unity3d.com/Packages/com.unity.webrtc@3.0/manual/requirements.html). La [guía de instalación del ejemplo del evento](https://picospaceprogram.com/setup/unity.md) indica Unity 6.6 para ese flujo. El plugin WebRTC de Android requiere ARM64 con IL2CPP y Unity lo marca como obsoleto. El spike verifica compilación, carga del plugin nativo, codificación y recepción desde el APK, siguiendo el [ejemplo de `VideoStreamTrack` con `RenderTexture`](https://docs.unity3d.com/Packages/com.unity.webrtc@3.0/manual/videostreaming.html). Registrar la combinación que funcione y su evidencia. [Estado del paquete](https://github.com/Unity-Technologies/com.unity.webrtc) · [Versiones de Node.js](https://nodejs.org/en/about/previous-releases)

## 4. Sesión y transporte

### 4.1 Identidad y recuperación

- El servidor genera el código con un generador criptográfico y seis caracteres de un alfabeto sin caracteres ambiguos. El código se usa para la primera entrada. Una vez asignado el cupo, queda reservado al mismo experto durante toda la sesión.
- El servidor emite un token opaco distinto por rol. El token permite recuperar la misma sesión y se invalida al cerrarla. Web y APK lo conservan durante la sesión. El enlace de invitación contiene solo el código.
- La sala está **en espera** hasta el primer ingreso válido. Tras asignar el cupo está **reservada** durante la negociación, la conexión y la recuperación. Se **cierra** por vencimiento en espera, salida voluntaria, expiración de la recuperación o reinicio del servidor. Para volver tras un cierre, el usuario crea una sala nueva.
- El APK inicia la negociación. Cada intento tiene una generación para ignorar ofertas, respuestas y candidatos ICE anteriores. Se encolan candidatos hasta recibir la descripción remota. El backend comunica presencia y cupos. La web confirma el primer fotograma utilizable y la disponibilidad del canal de dibujo.
- Se detectan las caídas de señalización por cierre o latido y las de medios por el estado del transporte. Probar inicialmente latido cada 5 s y timeout de 10 s. El servidor reserva los cupos durante 30 s desde el primer reporte de caída del transporte o desde que detecta la pérdida de señalización. Los clientes pausan el dibujo al detectar la caída. Reanudar WSS con el token y restablecer los medios si hace falta. La ventana termina al recuperar la sesión o al llegar al vencimiento. En este último caso, mostrar la acción para crear o unirse a una nueva sala.

El protocolo WebSocket tiene una versión y mensajes `create`, `join`, `allow-share`, `recover`, `resume`, `leave`, `heartbeat`, `signal` y `peer-ready`. `signal` incluye el tipo de señal (oferta, respuesta o ICE) y la generación. El APK inicia el envío de medios cuando el visor autorizó y hay experto asignado. Los clientes distinguen código inválido, código vencido, sala ocupada, límite de intentos y sesión cerrada. El servidor valida el rol antes de reenviar. Cuando se requiere TURN, su endpoint de credenciales recibe un token de rol vigente y emite credenciales con caducidad.

### 4.2 Transporte principal y respaldo por canal

**WebRTC es la primera opción.** Un solo enlace lleva video adaptativo, audio en tiempo real y mensajes de dibujo. Su elección para el APK depende de la prueba local con el runtime y el plugin de Unity reales. Conservar los canales WebRTC que superen su prueba y activar solo el respaldo que el fallo requiera.

| Resultado de la prueba local | Perfil elegido |
| --- | --- |
| Funcionan video con identidad de fotograma, audio web → visor y DataChannel. | WebRTC para los tres canales. Habilitar voz de retorno si el micrófono del emulador funciona. |
| Falla la codificación de video o la asociación fiable imagen–pose con WebRTC. | JPEG por WebSocket binario con `frameId` en cabecera. Mantener audio y dibujo por WebRTC cuando pasen sus pruebas. |
| Falla un canal específico de voz o dibujo. | Conservar el video que pasó. Activar voz web → visor con PCM por WebSocket o enviar dibujo por el WebSocket de control, según el canal afectado. |
| El plugin WebRTC falla por completo. | JPEG para video, PCM con **Mantener para hablar** para voz web → visor y WebSocket de control para dibujo. Mantener códigos, anclaje y reconexión. |

**Video de respaldo.** Enviar JPEG con ID en una conexión binaria propia, autenticada por sala y rol. La relación determinista entre imagen e ID preserva el anclaje. Apuntar a 540p/10 fps con colas acotadas y reemplazar los fotogramas pendientes por el más reciente cuando se acumulan. Evitar que la cola de video ocupe la conexión de dibujo.

**Voz de respaldo.** El experto mantiene presionado un control para transmitir. Chrome captura con `getUserMedia` y `AudioWorklet`. Emite PCM mono de 16 kHz a 16 bits, en paquetes numerados de 20 ms, por un WebSocket de audio separado del video. Unity reproduce con un búfer corto acotado y descarta audio atrasado. Soltar el control o perder foco detiene la captura del gesto de voz y la salida queda inactiva al consumir el audio vigente. Probar con video y dibujo activos. El canal independiente evita la cola de JPEG en la misma conexión. La red puede seguir introduciendo demoras en TCP, por eso se requiere una medición remota antes del release. [AudioWorklet](https://developer.mozilla.org/en-US/docs/Web/API/AudioWorklet) · [Reproducción PCM en Unity](https://docs.unity3d.com/6000.0/Documentation/ScriptReference/AudioClip.Create.html)

**Decisión local el 27 de diciembre.** La combinación elegida debe demostrar 120 s estables, voz web → visor y un trazo anclado sobre un fotograma real con movimiento. Los mínimos iniciales de prueba figuran en CA-04 a CA-06 y CA-11. El perfil queda fijo al crear la sala y se conserva al reanudarla. Si falla el acceso del APK al servidor local, resolver la red antes de atribuir el fallo al transporte. Si ningún perfil demuestra video, voz y anclaje, registrar el fallo y revisar el alcance. La entrega mantiene voz web → visor como requisito.

**Confirmación con dominio.** Una vez superada la prueba local, publicar y repetir el flujo desde otra red. Validar TURN forzado si el perfil usa WebRTC y medir el relay si usa JPEG o PCM. Un fallo de conexión entre redes reabre la decisión de red o despliegue antes de aprobar el release.

## 5. Contrato espacial y de anotaciones

### 5.1 Fotograma, pose y área útil

1. Cada captura lleva un `frameId` de 32 bits que aumenta durante la sala y continúa tras recuperar la misma sesión. Unity guarda la pose, la proyección y el área útil del render correspondiente, con su orientación. El historial conserva inicialmente los últimos 5 s. Un trazo aceptado mantiene su referencia hasta terminar, cancelar o alcanzar 10 s.
2. En WebRTC, probar una franja de alto contraste fuera del área útil, con patrón de sincronización y verificación de integridad. La web lee el identificador de la copia que realmente presenta al experto. `requestVideoFrameCallback` ayuda a obtener esa copia. Una correlación alternativa por timestamp exige una misma clave comprobada en el emisor y el receptor. [API de fotogramas del navegador](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback)
3. En JPEG, la web enlaza la imagen con el identificador de su cabecera antes de presentarla. Con cada transporte de video, la región útil conserva su relación de aspecto y el puntero se normaliza dentro de ella, descontando márgenes y franja. Un cambio de resolución durante un trazo anclado conserva la copia congelada y su geometría hasta que termine el gesto.
4. **Modo anclado.** Al presionar el puntero sobre un fotograma válido, congelar esa copia en la web y enviar el primer punto con `begin`. Unity valida y retiene la pose, proyecta ese primer punto y confirma. La web muestra el trazo provisional, acumula los puntos restantes en una cola acotada mientras espera y los envía por lotes al recibir la confirmación.
5. **Modo pantalla.** La web conserva el video en vivo. Unity proyecta los puntos en el plano local a 2 m con la proyección de la cámara compartida. La marca acompaña sus movimientos y se dibuja sobre la escena para conservar su visibilidad.
6. Si se corrompe el ID, falta la pose o se excede el tiempo del gesto, descartar la previsualización, retomar el video y pedir repetir. En ambos modos, finalizar el segmento al salir del área de dibujo y cancelar con `pointercancel`. Unity aplica la pose histórica al anclaje y rechaza referencias inválidas.

### 5.2 Proyección y estado

- Convertir `(u,v)` de la imagen útil con origen arriba a la izquierda al sistema de proyección de Unity. Construir el rayo con la proyección y la pose registradas. Verificar centro, cuatro esquinas e inversión vertical con una escena calibrada.
- Hacer raycast contra la capa anotable de la máquina y su superficie de respaldo. Dibujar cada segmento válido y separar los huecos sin impacto. Aplicar un desplazamiento pequeño sobre la superficie para evitar que el trazo parpadee por coincidir con la geometría.
- Unity mantiene la lista autoritativa de trazos. Se admite un gesto a la vez y se deshabilitan **Deshacer** y **Borrar todo** durante el gesto. El navegador envía `end` después de enviar los puntos pendientes, incluso si el gesto terminó mientras esperaba `beginAck`. La confirmación de `end` registra el gesto terminado. La web retira el overlay al volver al directo o al recibir el cierre del gesto en modo pantalla. El video devuelto por Unity muestra el trazo real. `undo` y `clear` modifican los trazos confirmados y reciben confirmación.
- Una caída cancela el gesto en curso. Los trazos que Unity ya haya confirmado sobreviven a `resume`. Generación, IDs de trazo y revisión de estado permiten ignorar duplicados y reconocer la lista vigente. Cerrar o reemplazar la sala elimina las anotaciones.

### 5.3 Mensajes de dibujo v1

| Mensaje | Datos esenciales |
| --- | --- |
| `begin` | `id`, modo, generación, primer punto normalizado y `frameId` en modo anclado. |
| `beginAck` | `id`, aceptación o motivo como pose vencida, gesto en curso o datos inválidos. |
| `points` | `id` y lote ordenado de coordenadas. Enviar en intervalos aproximados de 16–33 ms; validar rango, número de puntos y tamaño. |
| `end`, `cancel` | `id` del gesto activo. |
| `undo`, `clear` | Operación con ID de comando para evitar duplicados. |
| `result`, `state` | Resultado, revisión y disponibilidad de deshacer. Emitir estado al recuperar la sala. |

La pose queda en Unity. El navegador transmite coordenadas, modo y referencia del fotograma. El transporte y el anclaje se mantienen desacoplados para probar otro transporte sin modificar el cálculo espacial.

## 6. Criterios de aceptación

**Entorno.** Usar APK instalado, escena de prueba, Chrome en primer plano y hardware y versiones registrados. Medir primero el entorno local y repetir el perfil elegido tras publicar. Separar resultados de ruta directa, TURN y relay WebSocket. Los máximos p95 de respaldo son umbrales iniciales de la prueba local. Para latencias, usar 30 eventos por condición y registrar punto de inicio y final con una captura o reloj común. Medir voz con video activo y capturar un pulso en ambos extremos. Usar movimiento controlado para detectar fotogramas congelados.

| CA | Prueba y resultado esperado |
| --- | --- |
| CA-01 · Ingreso | Con visor autorizado, Chrome muestra la primera imagen identificable y habilita dibujo en menos de 5 s desde **Unirse**, en LAN de referencia. Probar también el enlace de invitación. |
| CA-02 · Código | Probar código erróneo, código de espera vencido con latidos activos y límite de intentos. Cada caso termina con un mensaje accionable. |
| CA-03 · Caída | Cortar red 10 s durante un gesto y restaurar. Recuperar video, dibujo y el audio habilitado dentro de los 30 s de la detección, sin reingresar el código. Conservar un trazo confirmado y descartar el gesto interrumpido. Al vencer la ventana, cerrar la sala. |
| CA-04 · Latencia de video | Medir cambio visible en la escena del visor → cambio visible en web. En local, p95 menor a 500 ms con WebRTC o menor a 750 ms con JPEG. Medir por separado desde otra red. |
| CA-05 · Estabilidad | En 120 s de movimiento, mantener el mínimo de fps y resolución del perfil sin pausas de 1 s o más sin fotogramas nuevos. Registrar resolución útil, fps efectivos y cantidad de pausas. |
| CA-06 · Voz del experto | Con micrófono web concedido, oír en el APK e indicar actividad con video y dibujo en uso. En local, p95 menor a 400 ms con WebRTC o menor a 600 ms con PCM por WebSocket. En respaldo, comprobar también que al soltar **Mantener para hablar** se cierra el gesto de voz. |
| CA-07 · Voz de retorno | Si el APK captura voz, el experto la oye. Los controles de silencio afectan la dirección correspondiente y conservan su estado al reanudar. |
| CA-08 · Anclaje | Dibujar sobre puntos de referencia de una placa o válvula calibrada a 1,5 m mientras se mueve la cámara. Medir la colocación inicial y después de rotar 25° y trasladar 30 cm. El error respecto de las referencias debe ser de hasta 3 cm en ambos casos. Registrar la deriva durante el movimiento. |
| CA-09 · Herramientas | La marca de pantalla acompaña la vista. Cambiar el modo afecta a los gestos nuevos. Deshacer elimina el último trazo confirmado y borrar limpia ambos modos. |
| CA-10 · Fotograma y borde | Repetir el anclaje con bandas de aspecto y resolución reducida. Con video WebRTC y movimiento, usar un contador de diagnóstico visible en la escena para cotejar el ID con el registro de Unity. En al menos 300 fotogramas por condición, exigir 99 % de IDs legibles y cero IDs incorrectos aceptados. Probar ID corrupto, pose vencida y un borde sin collider. Una referencia inválida genera aviso y el borde corta el segmento. |
| CA-11 · Respuesta de dibujo | Medir evento del puntero → render visible en Unity para el primer punto y los siguientes. En local, p95 menor a 300 ms con DataChannel o menor a 400 ms con WebSocket. El criterio de anclaje CA-08 se mantiene con cualquier transporte. |
| CA-12 · Cupo | Dos expertos intentan entrar a la vez. Uno entra y el otro recibe aviso. Durante recuperación se conserva el cupo para el token válido. |
| CA-13 · Panel y captura | Con input simulado, abrir sala, compartir y leer el código y los estados. El experto ve escena y trazos, y el panel de sesión queda fuera del encuadre capturado. |
| CA-14 · Control local | El visor mantiene los medios inactivos hasta autorización. Al terminar, ambos lados muestran cierre, los medios paran, los tokens dejan de servir y la próxima sala inicia limpia. |
| CA-15 · Audio degradado | Denegar micrófono web, simular bloqueo de reproducción y probar un emulador sin captura de retorno. Mostrar estado y acción pertinente. Verificar que siga disponible el dibujo. |
| CA-16 · Acceso remoto | Con el dominio HTTPS/WSS, repetir sala, video, voz y trazo desde dos redes. Si el perfil usa WebRTC, forzar TURN y comprobar el candidato relay y las credenciales de sala. Si usa WebSocket para medios, comprobar autenticación y descarte bajo un enlace lento. Registrar latencias y revisar que la voz permita guiar el trazo en vivo. |
| CA-17 · Capacidad | Mantener 20 salas de señalización con dos clientes simulados por sala, sin cruces de mensajes. Medir consumo y capacidad de medios por separado. |
| CA-18 · Prueba de tercero | Una persona instala el APK de release desde otra máquina y red, sigue solo el README, comparte, se une por la URL pública, dibuja, verifica el anclaje, comprueba el audio disponible y termina. |

Automatizar el parser, asignación de roles, expiración y reanudación en el servidor. En Unity, cubrir proyección, historial de pose y estado de trazos. En el navegador, probar el mapeo del puntero y el decodificador de la marca. Un visor simulado en otra pestaña puede facilitar desarrollo web. Los resultados de aceptación usan el APK en el emulador. Registrar por prueba fecha, perfil, versiones, red, resultado, medida y evidencia.

## 7. Plan y entregables

| Fechas | Hito | Evidencia de salida |
| --- | --- | --- |
| 16–20 dic | Preparación | Cuenta PICO, Devpost y Discord, búsqueda de representante, versiones candidatas, APK mínimo instalado y ruta de build y acceso al host registradas. |
| 21–27 dic | Spike vertical local | Servidor en la PC, APK en el emulador y Chrome en localhost. Probar video, voz y un trazo anclado que resiste movimiento. Activar solo el respaldo que haga falta y registrar perfil y mediciones. |
| 28 dic–3 ene | Sesión web y dominio | Completar código, cupos, permisos y reanudación. Publicar después del flujo local y probar HTTPS/WSS, otra red y TURN forzado si corresponde. |
| 4–13 ene | Núcleo Unity | Cámara definitiva, asociación fotograma–pose, anclaje, modo pantalla y voz del perfil elegido. |
| 14–20 ene | Demo y anotaciones | Máquina virtual, herramientas, panel y feedback. Ejecutar CA-08, CA-09 y CA-10 con la escena final. |
| 21–27 ene | Robustez y candidato | Ejecutar pruebas de red, permisos, reconexión y capacidad. Ensayo con un tercero desde otra red. Completar la documentación en inglés. |
| 28–30 ene | Entrega interna | Congelar release, ensayar y grabar en el emulador, verificar accesos y enviar con margen. |

**Entrega del concurso**

- GitHub con código, assets, instrucciones y licencia visible en **About**. Si es privado, otorgar el acceso de lectura que piden las reglas a `@picospaceprogram-judge`. Mantener repo, acceso y APK disponibles y sin cambios hasta el anuncio, sujeto a las excepciones oficiales.
- Publicar APK instalable en un release e identificar tag, commit y SHA-256. El README incluye versión del emulador, configuración de input, URL pública, permisos y una prueba de cinco minutos. Mantener el servicio accesible para la evaluación hasta el anuncio de ganadores.
- Publicar un video de menos de tres minutos en YouTube público con la app real en el emulador. Mostrar creación de sala, voz disponible, trazo en la válvula y movimiento de cabeza. Usar materiales en inglés o adjuntar la traducción que piden las reglas.
- Describir inspiración, implementación, próximos pasos, herramientas y modelos de IA realmente usados. Si se postula a Agentic Workflow, explicar en el video cómo se usaron el agente y PICO CLI. El registro de desarrollo guarda herramienta, modelo, uso y evidencia revisable. Postular a Frontier Models queda condicionado a integrar un modelo en la experiencia.
- La residencia legal en Argentina permite contribuir en un equipo con representante elegible, según las condiciones de participación. Los premios se reservan a los integrantes elegibles. Un equipo puede presentar hasta cinco proyectos sustancialmente distintos y una persona puede representar a un solo equipo u organización. [Reglas oficiales, secciones 3–5 y 8](https://pico-space-program.devpost.com/rules)

**Operación.** Después de la prueba local y antes de congelar el APK, fijar dominio y propietario operativo. Mantener el endpoint del APK estable y documentar recuperación del servicio detrás del mismo dominio. Un reinicio del backend finaliza las salas en memoria. Los clientes muestran el cierre y permiten crear una sala nueva. Registrar salud, conexiones, ruta de medios y uso de ancho de banda sin persistir contenido de sesión.

**Estructura prevista**

~~~text
docs/spec.md
docs/decisions.md
docs/measurements.md
unity/
web/
server/
AI_LOG.md
README.md
LICENSE
~~~

## 8. Decisiones pendientes

| Pendiente | Cómo se cierra | Cuándo |
| --- | --- | --- |
| **Toolchain e input.** Versión exacta de Unity, SDK, ABI, API gráfica y control disponible. | APK mínimo construido, instalado y operable. Guardar matriz y pasos en el README. | Preparación / spike |
| **Transporte y audio locales.** Compatibilidad del plugin, enrutamiento emulador → host, codificación, identidad de fotograma y voz real. | Demostrar CA-08 y medir video, dibujo y voz en APK. Elegir por canal según el fallo observado y confirmar los umbrales iniciales con mediciones. | 27 dic |
| **Operación del servicio público.** Proveedor, dominio, presupuesto, capacidad del relay y responsable durante la evaluación. | Tras la prueba local, publicar con TLS, repetir el flujo en otra red, verificar TURN o relay WebSocket según corresponda y documentar la recuperación del backend. | Al pasar a dominio |
| **Representante y publicación.** Persona elegible autorizada, titular del repo y responsable del envío. | Confirmar con el equipo y comprobar accesos y cuentas de entrega. | Representante en preparación. Accesos con el candidato. |

La máquina virtual estática es el alcance adoptado para esta versión. Si se requiere marcar equipo físico, se abre una decisión de producto con requisitos propios de captura, geometría y pruebas en el entorno objetivo.

## 9. Procedencia

- SDD Link VR v0.1, 15 de diciembre de 2026. Base de producto, requisitos, riesgos, cronograma y entrega.
- «Quest 3 vs. PICO.pdf», páginas 1–5 y 12 para referencias técnicas y páginas 8–10 para el contexto de múltiples envíos. Las decisiones y requisitos de esta especificación se sustentan en el alcance de Link VR y en las fuentes primarias enlazadas.
- La v0.3 fija la prueba local antes del dominio y conserva la voz del experto como requisito del transporte de respaldo.
