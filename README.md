# VR Link PICO

Asistencia remota 1:1 dentro de una escena Unity para PICO OS 6. El experto entra desde Chrome, recibe video en vivo, puede hablar con el usuario del visor y dibuja una marca que permanece sobre un objeto de la escena.

**Estado** · Especificación v0.3 y preparación de la prueba técnica local. [SDD del proyecto](docs/spec.md)

## Qué instalar para desarrollar en Windows

| Herramienta | Preparación |
| --- | --- |
| Git para Windows | Ya está instalado en la PC de desarrollo. Para subir cambios se necesita acceso de escritura al repositorio. |
| Unity Editor | Probar primero **6000.3.25f1**, la versión de la plantilla oficial PICOXR. Instalar mediante Unity Hub o la CLI oficial de Unity. Agregar **Android Build Support**, **Android SDK & NDK Tools** y **OpenJDK** para ese editor. En la PC se detectó 6000.0.66f2 con sus propios módulos Android. [Plantillas de PICO](https://github.com/Pico-Developer/PICO-Unity-Project-Templates#unity-version) · [Versión del editor](https://unity.com/releases/editor/whats-new/6000.3.25f1) |
| PICO Emulator | Instalar la versión oficial standalone con la imagen de PICO OS 6. [Requisitos del emulador](https://developer.picoxr.com/document/pico-unity-quickstart/pico-emulator/) |
| PICO CLI | Instalar el paquete oficial `@picoxr/pico-cli` con npm y configurar el flujo Unity. En la PC ya está Node.js 24.12.0 con npm. [Inicio rápido de PICO CLI](https://developer.picoxr.com/document/pico-cli/quickstart-common/) |
| Chrome de escritorio | Ya está instalado. Para probar voz web → visor se usa un micrófono accesible desde Chrome. |

En Unity, agregar el **PICO Unity SDK para OS 6** como dependencia del proyecto. WebRTC para Unity es un candidato de la prueba técnica. Su rama documentada de Unity coincide con 6000.3 y su plugin para Android requiere ARM64 con IL2CPP. Verificar que el APK lo pueda cargar y usar en el emulador antes de confirmar el transporte. [PICO Unity SDK](https://github.com/Pico-Developer/PICO-Unity-SDK) · [Requisitos de WebRTC para Unity](https://docs.unity3d.com/Packages/com.unity.webrtc@3.0/manual/requirements.html)

## Orden de trabajo

1. Levantar el servidor en la PC, abrir Chrome en localhost e instalar el APK de desarrollo en el emulador. Probar voz, video y un trazo anclado mientras se mueve la cámara.
2. Elegir el transporte de cada canal con el resultado de la prueba. Priorizar WebRTC y activar el respaldo por WebSocket para los canales que lo necesiten.
3. Con el flujo local funcionando, pasar a un dominio HTTPS/WSS. Repetir desde otra red y verificar TURN si el perfil elegido usa WebRTC.
