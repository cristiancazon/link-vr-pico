#if LINKVR_WEBRTC_SPIKE
using System;
using System.Collections;
using System.Text;
using Unity.WebRTC;
using UnityEngine;
using UnityEngine.Networking;

namespace LinkVr.Spike
{
    public sealed partial class WebRtcSpike
    {
        private const string RoomLog = "[LinkVR Room]";
        private const float RoomHeartbeatSeconds = 5f;
        private const float DisconnectGraceSeconds = 2f;
        private bool roomMode;
        private HeadsetRoomPanel roomPanel;
        private UnityWebRequest roomRequest;
        private Coroutine roomNegotiation;
        private Coroutine roomRtcUpdate;
        private RoomState roomState;
        private string roomCode, roomToken, roomAttemptedOffer;
        private string roomNotice = "Creando sala…";
        private bool roomCreatePending = true;
        private bool roomCreating, roomSharePending, roomSharingRequest, roomLeavePending, roomServiceUnavailable;
        private bool roomDrawClosed, roomAudioConfigured;
        private float roomHeartbeatAt, roomRetryOfferAt;
        private float roomDisconnectedAt = -1f;
        private int? roomResumedGeneration;
        private int roomLeaveAttempts;

        [Serializable]
        private sealed class RoomIdentity
        {
            public string code;
            public string token;
            public string role;
            public RoomState state;
        }

        [Serializable]
        private sealed class RoomState
        {
            public string code;
            public int generation;
            public bool sharing;
            public bool hasExpert;
            public string offer;
            public string answer;
            public string phase;
            public string reason;
        }

        [Serializable]
        private sealed class RoomAnswer
        {
            public string action = "answer";
            public int generation;
            public string sdp;
        }

        private void StartRoom()
        {
            var camera = Camera.main;
            if (camera == null)
            {
                Debug.LogError($"{RoomLog} Scene has no MainCamera for the session panel.");
                return;
            }
            roomPanel = new HeadsetRoomPanel(camera);
            StartCoroutine(PollRoom());
        }

        private void UpdateRoom()
        {
            if (roomPanel == null)
                return;

            bool canStart = roomToken == null && !roomCreating && !roomCreatePending;
            bool canShare = roomToken != null && !roomLeavePending && !roomSharePending && !roomSharingRequest && roomState?.sharing == false;
            bool canEnd = roomToken != null && !roomLeavePending;
            var input = roomPanel.ReadControl();
            if (input == HeadsetRoomPanel.Control.End && canEnd)
            {
                roomLeavePending = true;
                roomSharePending = false;
                roomLeaveAttempts = 0;
                roomRequest?.Abort();
                StopRoomMedia(false);
                Debug.Log($"{RoomLog} Media stopped locally.");
            }
            else if (canStart && (input == HeadsetRoomPanel.Control.NewRoom || input == HeadsetRoomPanel.Control.Primary))
            {
                roomCreatePending = true;
                canStart = false;
            }
            else if (canShare && (input == HeadsetRoomPanel.Control.Share || input == HeadsetRoomPanel.Control.Primary))
            {
                roomSharePending = true;
                canShare = false;
            }

            bool disconnected = peer?.ConnectionState is RTCPeerConnectionState.Disconnected or RTCPeerConnectionState.Failed;
            if (disconnected && roomDisconnectedAt < 0f)
                roomDisconnectedAt = Time.realtimeSinceStartup;
            else if (!disconnected)
                roomDisconnectedAt = -1f;

            string primaryLabel = roomToken == null ? "Nueva sala" : roomState?.sharing == true ? "Compartiendo" : "Compartir";
            roomPanel.Show(roomCode, GetRoomPanelState(), primaryLabel, !roomLeavePending && (canStart || canShare), canEnd && !roomLeavePending);
        }

        private string GetRoomPanelState()
        {
            if (roomLeavePending) return "Terminando sesión…";
            if (roomCreating || roomCreatePending) return "Creando sala…";
            if (roomToken == null) return roomNotice;
            if (roomServiceUnavailable) return "Reconectando con el servidor…";
            if (roomSharePending || roomSharingRequest) return "Activando uso compartido…";
            if (roomState?.sharing != true) return "Listo para compartir";
            if (peer?.ConnectionState == RTCPeerConnectionState.Connected && draw?.ReadyState == RTCDataChannelState.Open)
                return "Conectado";
            if (roomState.phase == "reconnecting" || roomDisconnectedAt >= 0f) return "Reconectando…";
            return roomState.hasExpert ? "Conectando…" : "Esperando al experto";
        }

        private IEnumerator PollRoom()
        {
            var interval = new WaitForSecondsRealtime(0.25f);
            while (true)
            {
                if (roomCreatePending)
                    yield return CreateRoom();
                else if (roomToken != null)
                    yield return RefreshRoom();
                yield return interval;
            }
        }

        private IEnumerator CreateRoom()
        {
            roomCreatePending = false;
            roomCreating = true;
            using var request = MakeRoomRequest("/api/rooms", null, "{}");
            roomRequest = request;
            yield return request.SendWebRequest();
            roomRequest = null;
            roomCreating = false;

            var created = ReadRoomJson<RoomIdentity>(request);
            if (created?.role != "headset" || string.IsNullOrEmpty(created.token) || !ValidRoomCode(created.code) || created.state == null)
            {
                roomNotice = "No se pudo crear la sala";
                Debug.LogWarning($"{RoomLog} Create failed ({request.responseCode}): {request.error}");
                yield break;
            }

            roomCode = created.code;
            roomToken = created.token;
            roomHeartbeatAt = Time.realtimeSinceStartup + RoomHeartbeatSeconds;
            Debug.Log($"{RoomLog} Room created.");
            ApplyRoomState(created.state);
        }

        private IEnumerator RefreshRoom()
        {
            float now = Time.realtimeSinceStartup;
            string action = null;
            string payload = null;
            if (roomLeavePending)
                action = "leave";
            else if (roomSharePending)
            {
                action = "share";
                roomSharePending = false;
                roomSharingRequest = true;
            }
            else if (RoomNeedsResume(now))
            {
                action = "resume";
                payload = $"{{\"action\":\"resume\",\"generation\":{roomState.generation}}}";
            }
            else if (now >= roomHeartbeatAt)
            {
                action = "heartbeat";
                roomHeartbeatAt = now + RoomHeartbeatSeconds;
            }

            using var request = action == null ? MakeRoomRequest(RoomPath, roomToken) :
                MakeRoomRequest(RoomPath + "/action", roomToken, payload ?? $"{{\"action\":\"{action}\"}}");
            roomRequest = request;
            yield return request.SendWebRequest();
            roomRequest = null;
            roomSharingRequest = false;

            if (roomLeavePending && action != "leave")
                yield break;

            var state = ReadRoomJson<RoomState>(request);
            if (action == "leave")
            {
                if (state?.phase == "ended" || IsMissingRoom(request) || ++roomLeaveAttempts >= 3)
                {
                    if (state == null && !IsMissingRoom(request))
                        Debug.LogWarning($"{RoomLog} Leave could not be confirmed by signaling ({request.responseCode}).");
                    CloseRoom("Sesión terminada");
                }
                yield break;
            }

            if (state?.code != roomCode)
            {
                if (IsMissingRoom(request))
                    CloseRoom("La sala ya no está disponible");
                else
                    roomServiceUnavailable = true;
                yield break;
            }

            if (action == "resume")
                roomResumedGeneration = state.generation;
            if (action == "share" && state.sharing)
                Debug.Log($"{RoomLog} Sharing authorized.");
            ApplyRoomState(state);
        }

        private bool RoomNeedsResume(float now)
        {
            if (roomState?.sharing != true || !roomState.hasExpert)
                return false;
            if (roomDrawClosed || (peer == null && roomNegotiation == null && !string.IsNullOrEmpty(roomState.answer)) ||
                peer?.ConnectionState == RTCPeerConnectionState.Failed ||
                (roomDisconnectedAt >= 0f && now - roomDisconnectedAt >= DisconnectGraceSeconds))
                return true;
            return roomState.phase == "reconnecting" && roomState.reason == "heartbeat_timeout" &&
                roomResumedGeneration != roomState.generation && string.IsNullOrEmpty(roomState.offer);
        }

        private void ApplyRoomState(RoomState state)
        {
            roomServiceUnavailable = false;
            if (state.phase == "ended")
            {
                string notice = state.reason switch
                {
                    "code_expired" => "El código venció",
                    "recovery_expired" => "Se perdió la conexión",
                    _ => "Sesión terminada"
                };
                CloseRoom(notice);
                return;
            }

            bool generationChanged = roomState != null && state.generation != roomState.generation;
            bool noOffer = !state.sharing || !state.hasExpert || string.IsNullOrEmpty(state.offer);
            if (generationChanged || (noOffer && (roomNegotiation != null || peer != null)))
                StopRoomMedia(state.sharing);

            if (state.phase != "reconnecting")
                roomResumedGeneration = null;
            else if (generationChanged)
                roomResumedGeneration = state.generation;
            roomState = state;

            if (noOffer || roomNegotiation != null || peer != null || !string.IsNullOrEmpty(state.answer))
                return;
            if (roomAttemptedOffer == state.offer && Time.realtimeSinceStartup < roomRetryOfferAt)
                return;

            roomAttemptedOffer = state.offer;
            if (!roomAudioConfigured && (audioDiagnostics || lowLatencyAudio || androidAudioTrack))
            {
                ConfigureAudio();
                roomAudioConfigured = true;
            }
            roomRtcUpdate ??= StartCoroutine(WebRTC.Update());
            roomNegotiation = StartCoroutine(NegotiateRoom(state));
        }

        private IEnumerator NegotiateRoom(RoomState state)
        {
            yield return AnswerOffer(new SignalState { generation = state.generation, offer = state.offer }, true);
            roomNegotiation = null;
            roomRetryOfferAt = Time.realtimeSinceStartup + 2f;
        }

        private void CloseRoom(string notice)
        {
            Debug.Log($"{RoomLog} Room closed.");
            StopRoomMedia(false);
            roomState = null;
            roomCode = roomToken = null;
            roomLeavePending = false;
            roomSharePending = false;
            roomServiceUnavailable = false;
            roomResumedGeneration = null;
            roomNotice = notice;
        }

        private void StopRoomMedia(bool keepCapture)
        {
            var request = activeRequest;
            request?.Abort();
            if (roomNegotiation != null)
            {
                StopCoroutine(roomNegotiation);
                roomNegotiation = null;
            }
            request?.Dispose();
            activeRequest = null;
            ReleaseSession(keepCapture);
            roomAttemptedOffer = null;
            roomDrawClosed = false;
            roomDisconnectedAt = -1f;
            if (!keepCapture && roomRtcUpdate != null)
            {
                StopCoroutine(roomRtcUpdate);
                roomRtcUpdate = null;
            }
        }

        private string RoomPath => "/api/rooms/" + roomCode;

        private UnityWebRequest MakeRoomAnswer(int generation, string sdp) => MakeRoomRequest(RoomPath + "/action", roomToken,
            JsonUtility.ToJson(new RoomAnswer { generation = generation, sdp = sdp }));

        private static UnityWebRequest MakeRoomRequest(string path, string token, string payload = null)
        {
            var request = new UnityWebRequest(Relay + path, payload == null ? "GET" : "POST")
            {
                timeout = RequestTimeoutSeconds,
                downloadHandler = new DownloadHandlerBuffer()
            };
            if (payload != null)
            {
                request.uploadHandler = new UploadHandlerRaw(Encoding.UTF8.GetBytes(payload));
                request.SetRequestHeader("Content-Type", "application/json");
            }
            if (token != null)
                request.SetRequestHeader("Authorization", "Bearer " + token);
            return request;
        }

        private static T ReadRoomJson<T>(UnityWebRequest request) where T : class
        {
            if (request.result != UnityWebRequest.Result.Success)
                return null;
            try { return JsonUtility.FromJson<T>(request.downloadHandler.text); }
            catch (ArgumentException) { return null; }
        }

        private static bool ValidRoomCode(string code)
        {
            const string alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
            if (code == null || code.Length != 6)
                return false;
            foreach (char character in code)
                if (alphabet.IndexOf(character) < 0)
                    return false;
            return true;
        }

        private static bool IsMissingRoom(UnityWebRequest request) => request.responseCode is 401 or 403 or 404 or 410;
    }
}
#endif
