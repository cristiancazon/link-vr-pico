#if LINKVR_WEBRTC_SPIKE
using System;
using System.Collections;
using System.Text;
using System.Threading;
using Unity.WebRTC;
using UnityEngine;
using UnityEngine.Networking;
using UnityEngine.Rendering.Universal;
using UnityEngine.UI;
using Stopwatch = System.Diagnostics.Stopwatch;

namespace LinkVr.Spike
{
    public sealed partial class WebRtcSpike : MonoBehaviour
    {
        private const string LogPrefix = "[LinkVR Spike]";
        private const string Relay = "http://127.0.0.1:8787";
        private const int DefaultWidth = 960;
        private const int DefaultHeight = 540;
        private const int RequestTimeoutSeconds = 4;
        private const float IceTimeoutSeconds = 12f;
        private const int VoiceBadgeHoldMs = 600;

        private UnityWebRequest activeRequest;
        private RTCPeerConnection peer;
        private RTCDataChannel draw;
        private VideoStreamTrack video;
        private AudioStreamTrack remoteAudio;
        private AudioSource audioSource;
        private RenderTexture texture;
        private Camera captureCamera;
        private SpikeAnchor anchor;
        private readonly float[] audioSamples = new float[256];
        private bool heardAudio;
        private bool lowResolution;
        private bool frameDiagnostics;
        private bool latencyDiagnostics;
        private bool audioDiagnostics;
        private bool lowLatencyAudio;
        private bool androidAudioTrack;
        private bool apkAudioProbe;
        private AudioPulseDetector audioPulseDetector;
        private AndroidVoicePlayback nativeVoice;
        private ApkVoiceProbe voiceProbe;
        private bool reportedAudioProbeReady;
        private GameObject voiceBadge;
        private bool? reportedVoiceActivity;

        [Serializable]
        private sealed class SignalState
        {
            public int generation;
            public string offer;
            public string answer;
        }

        [Serializable]
        private sealed class SignalAnswer
        {
            public int generation;
            public string sdp;
        }

        [Serializable]
        private sealed class ClockProbe
        {
            public string type = "clock-probe";
            public int id;
            public double receiveMs;
            public double sendMs;
        }

        [Serializable]
        private sealed class AudioPulse
        {
            public string type = "audio-pulse";
            public string source = "unity-playback-dsp";
            public string outputPath;
            public int sequence;
            public double observedMs;
            public double clockUncertaintyMs;
            public float level;
            public float threshold;
            public float noiseFloor;
            public float windowMs;
            public float dspBlockMs;
        }

        [Serializable]
        private sealed class AudioActivity
        {
            public string type = "audio-activity";
            public string source = "unity-voice-badge";
            public bool visible;
            public double observedMs;
            public int holdMs = VoiceBadgeHoldMs;
        }

        [Serializable]
        private sealed class ApkAudioPulse
        {
            public string type = "audio-test-pulse";
            public int id;
            public string source;
            public int durationMs = ApkVoiceProbe.DurationMs;
            public int frequency = ApkVoiceProbe.Frequency;
            public double observedMs;
            public double clockUncertaintyMs;
            public float dspBlockMs;
        }

        private sealed class ApkVoiceProbe
        {
            public const int DurationMs = 180;
            public const int Frequency = 1120;
            private int lastRequestedId;
            private int queuedId;
            private int samplesWritten;
            private int samplesRemaining;
            private int readingReady;
            private Reading reading;

            public struct Reading
            {
                public int id;
                public long ticks;
                public bool native;
                public float dspBlockMs;
            }

            public void Request(int id)
            {
                if (id > lastRequestedId && Interlocked.CompareExchange(ref queuedId, id, 0) == 0)
                    lastRequestedId = id;
            }

            public int Render(float[] data, int channels, int rate, out long ticks)
            {
                ticks = 0;
                if (channels <= 0 || rate <= 0)
                    return 0;

                int id = 0;
                int durationFrames = rate * DurationMs / 1000;
                if (samplesRemaining == 0)
                {
                    id = Interlocked.Exchange(ref queuedId, 0);
                    if (id == 0)
                        return 0;

                    ticks = Stopwatch.GetTimestamp();
                    samplesWritten = 0;
                    samplesRemaining = durationFrames;
                }

                Array.Clear(data, 0, data.Length);
                int frames = Math.Min(samplesRemaining, data.Length / channels);
                int rampFrames = Math.Max(1, rate * 4 / 1000);
                double phaseStep = 2.0 * Math.PI * Frequency / rate;
                for (int frame = 0; frame < frames; frame++)
                {
                    int position = samplesWritten + frame;
                    float ramp = Math.Min(1f, (float)Math.Min(position, durationFrames - position - 1) / rampFrames);
                    float sample = 0.22f * ramp * (float)Math.Sin(position * phaseStep);
                    for (int channel = 0; channel < channels; channel++)
                        data[frame * channels + channel] = sample;
                }

                samplesWritten += frames;
                samplesRemaining -= frames;
                return id;
            }

            public void Report(int id, long ticks, bool native, float dspBlockMs)
            {
                if (Volatile.Read(ref readingReady) != 0)
                    return;

                reading = new Reading { id = id, ticks = ticks, native = native, dspBlockMs = dspBlockMs };
                Volatile.Write(ref readingReady, 1);
            }

            public bool TryRead(out Reading value)
            {
                if (Volatile.Read(ref readingReady) == 0)
                {
                    value = default;
                    return false;
                }

                value = reading;
                Volatile.Write(ref readingReady, 0);
                return true;
            }
        }

        private sealed class AudioPulseDetector
        {
            private const float MinimumRms = 0.008f;
            private const int WindowsPerSecond = 200;
            private const int RearmQuietWindows = 18;

            // The audio thread writes these scalar observations. Update reads them without blocking playback.
            private readonly Reading[] readings;
            private int readIndex;
            private int writeIndex;
            private int sequence;
            private int windowSamples;
            private double squareSum;
            private int sampleCount;
            private bool pulseActive;
            private int quietWindows;
            private int activeWindows;
            private float noiseFloor = 0.001f;
            private long lastAudibleTicks;

            public AudioPulseDetector(bool reportPulses)
            {
                if (reportPulses)
                    readings = new Reading[32];
            }

            public bool WasRecentlyAudible()
            {
                long last = Volatile.Read(ref lastAudibleTicks);
                return last != 0 && Stopwatch.GetTimestamp() - last <= Stopwatch.Frequency * VoiceBadgeHoldMs / 1000;
            }

            public struct Reading
            {
                public int sequence;
                public long ticks;
                public float level;
                public float threshold;
                public float noiseFloor;
                public float windowMs;
                public float dspBlockMs;
                public bool native;
            }

            public void Observe(float[] data, int channels, int sampleRate, bool native)
            {
                if (channels <= 0 || sampleRate < WindowsPerSecond)
                    return;

                long observedTicks = Stopwatch.GetTimestamp();
                int samplesPerWindow = (sampleRate / WindowsPerSecond) * channels;
                if (samplesPerWindow != windowSamples)
                {
                    windowSamples = samplesPerWindow;
                    squareSum = 0.0;
                    sampleCount = 0;
                }

                float millisecondsPerSample = 1000f / (sampleRate * channels);
                foreach (float sample in data)
                {
                    squareSum += (double)sample * sample;
                    if (++sampleCount < windowSamples)
                        continue;

                    float rms = (float)Math.Sqrt(squareSum / windowSamples);
                    DetectOnset(rms, observedTicks, windowSamples * millisecondsPerSample, data.Length * millisecondsPerSample, native);
                    squareSum = 0.0;
                    sampleCount = 0;
                }
            }

            private void DetectOnset(float rms, long ticks, float windowMs, float dspBlockMs, bool native)
            {
                float threshold = Math.Max(MinimumRms, noiseFloor * 4f);
                if (rms >= (pulseActive ? threshold * 0.55f : threshold))
                    Volatile.Write(ref lastAudibleTicks, ticks);

                if (pulseActive)
                {
                    quietWindows = rms <= threshold * 0.55f ? quietWindows + 1 : 0;

                    // A lasting rise in room noise should not keep the detector latched indefinitely.
                    if (++activeWindows >= WindowsPerSecond && quietWindows == 0)
                        noiseFloor += (rms - noiseFloor) * 0.02f;

                    if (quietWindows >= RearmQuietWindows)
                    {
                        pulseActive = false;
                        quietWindows = 0;
                    }
                    return;
                }

                if (rms < threshold)
                {
                    noiseFloor += (rms - noiseFloor) * 0.04f;
                    return;
                }

                pulseActive = true;
                activeWindows = 0;
                if (readings == null)
                    return;

                int pulseSequence = ++sequence;
                int nextIndex = (writeIndex + 1) % readings.Length;
                if (nextIndex == Volatile.Read(ref readIndex))
                    return;

                readings[writeIndex] = new Reading
                {
                    sequence = pulseSequence,
                    ticks = ticks,
                    level = rms,
                    threshold = threshold,
                    noiseFloor = noiseFloor,
                    windowMs = windowMs,
                    dspBlockMs = dspBlockMs,
                    native = native
                };
                Volatile.Write(ref writeIndex, nextIndex);
            }

            public bool TryRead(out Reading reading)
            {
                if (readings == null || readIndex == Volatile.Read(ref writeIndex))
                {
                    reading = default;
                    return false;
                }

                reading = readings[readIndex];
                Volatile.Write(ref readIndex, (readIndex + 1) % readings.Length);
                return true;
            }
        }

        [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.AfterSceneLoad)]
        private static void Bootstrap()
        {
#if UNITY_ANDROID && !UNITY_EDITOR
            try
            {
                using var player = new AndroidJavaClass("com.unity3d.player.UnityPlayer");
                using var activity = player.GetStatic<AndroidJavaObject>("currentActivity");
                using var intent = activity.Call<AndroidJavaObject>("getIntent");
                bool enableSpike = intent.Call<bool>("getBooleanExtra", "linkvr_spike", false);
                bool enableRoom = intent.Call<bool>("getBooleanExtra", "linkvr_room", !enableSpike);
                if (!enableRoom && !enableSpike)
                    return;

                var spike = new GameObject(enableRoom ? "LinkVR Headset" : "LinkVR WebRTC Spike").AddComponent<WebRtcSpike>();
                spike.roomMode = enableRoom;
                spike.lowResolution = intent.Call<bool>("getBooleanExtra", "linkvr_low_resolution", false);
                spike.frameDiagnostics = intent.Call<bool>("getBooleanExtra", "linkvr_frame_diagnostics", false);
                spike.latencyDiagnostics = intent.Call<bool>("getBooleanExtra", "linkvr_latency_diagnostics", false);
                spike.audioDiagnostics = intent.Call<bool>("getBooleanExtra", "linkvr_audio_diagnostics", false);
                spike.lowLatencyAudio = intent.Call<bool>("getBooleanExtra", "linkvr_low_latency_audio", false);
                spike.androidAudioTrack = intent.Call<bool>("getBooleanExtra", "linkvr_android_audiotrack", false);
                spike.apkAudioProbe = intent.Call<bool>("getBooleanExtra", "linkvr_apk_audio_probe", false);
            }
            catch (AndroidJavaException error)
            {
                Debug.LogWarning($"{LogPrefix} Could not read opt-in Intent: {error.Message}");
            }
#endif
        }

        private void Start()
        {
            DontDestroyOnLoad(gameObject);
            if (roomMode)
            {
                StartRoom();
                return;
            }

            Debug.Log($"{LogPrefix} Enabled. Signaling: {Relay}, graphics: {SystemInfo.graphicsDeviceType}.");
            if (audioDiagnostics || lowLatencyAudio || androidAudioTrack)
                ConfigureAudio();
            StartCoroutine(WebRTC.Update());
            StartCoroutine(PollRelay());
        }

        private void ConfigureAudio()
        {
            var configuration = AudioSettings.GetConfiguration();
            LogAudioConfiguration("baseline", configuration);
            if (!lowLatencyAudio && !androidAudioTrack)
                return;

            configuration.sampleRate = 48000;
            configuration.dspBufferSize = 256;
            Debug.Log($"{LogPrefix} Low-latency audio requested: sampleRate={configuration.sampleRate} Hz, " +
                $"dspBufferSize={configuration.dspBufferSize} frames, speakerMode={configuration.speakerMode}.");
            bool applied = AudioSettings.Reset(configuration);
            Debug.Log($"{LogPrefix} Low-latency audio reset returned {applied}.");
            LogAudioConfiguration("after reset", AudioSettings.GetConfiguration());
        }

        private static void LogAudioConfiguration(string stage, AudioConfiguration configuration)
        {
            AudioSettings.GetDSPBufferSize(out int bufferSize, out int bufferCount);
            Debug.Log($"{LogPrefix} Audio configuration ({stage}): sampleRate={configuration.sampleRate} Hz, " +
                $"outputSampleRate={AudioSettings.outputSampleRate} Hz, dspBufferSize={bufferSize} frames, " +
                $"dspBufferCount={bufferCount}, speakerMode={configuration.speakerMode}.");
        }

        private void Update()
        {
            if (roomMode)
                UpdateRoom();

            if (audioSource != null && nativeVoice == null && !heardAudio)
            {
                audioSource.GetOutputData(audioSamples, 0);
                foreach (float sample in audioSamples)
                {
                    if (Mathf.Abs(sample) < 0.01f)
                        continue;

                    heardAudio = true;
                    Debug.Log($"{LogPrefix} Remote audio samples reached Unity playback.");
                    break;
                }
            }

            bool badgeVisible = UpdateVoiceBadge();
            if (audioDiagnostics && nativeVoice?.TakeStats() is string nativeStats)
                Debug.Log($"{LogPrefix} Android AudioTrack {nativeStats}");

            if (draw != null && draw.ReadyState == RTCDataChannelState.Open)
            {
                string state = anchor?.TakeState();
                if (state != null)
                    draw.Send(state);

                if (audioDiagnostics)
                {
                    if (audioPulseDetector != null)
                        SendAudioPulses(audioPulseDetector);
                    if (voiceProbe != null)
                        SendApkProbe();
                    if (voiceBadge != null && badgeVisible != reportedVoiceActivity)
                    {
                        draw.Send(JsonUtility.ToJson(new AudioActivity
                        {
                            visible = badgeVisible,
                            observedMs = Time.realtimeSinceStartupAsDouble * 1000.0
                        }));
                        reportedVoiceActivity = badgeVisible;
                    }
                }
            }
        }

        private bool UpdateVoiceBadge()
        {
            if (voiceBadge == null)
                return false;

            bool visible = audioPulseDetector != null && audioPulseDetector.WasRecentlyAudible();
            if (visible != voiceBadge.activeSelf)
                voiceBadge.SetActive(visible);

            return voiceBadge.activeInHierarchy;
        }

        private void SendAudioPulses(AudioPulseDetector detector)
        {
            while (detector.TryRead(out var reading))
            {
                var message = new AudioPulse
                {
                    sequence = reading.sequence,
                    outputPath = reading.native ? "android-audiotrack" : "unity-dsp",
                    level = reading.level,
                    threshold = reading.threshold,
                    noiseFloor = reading.noiseFloor,
                    windowMs = reading.windowMs,
                    dspBlockMs = reading.dspBlockMs
                };
                message.observedMs = MapAudioTimestamp(reading.ticks, out message.clockUncertaintyMs);
                draw.Send(JsonUtility.ToJson(message));
            }
        }

        private void SendApkProbe()
        {
            if (!reportedAudioProbeReady)
            {
                draw.Send("{\"type\":\"audio-test-ready\"}");
                reportedAudioProbeReady = true;
            }

            if (!voiceProbe.TryRead(out var reading))
                return;

            var message = new ApkAudioPulse
            {
                id = reading.id,
                source = reading.native ? "android-audiotrack" : "unity-dsp",
                dspBlockMs = reading.dspBlockMs
            };
            message.observedMs = MapAudioTimestamp(reading.ticks, out message.clockUncertaintyMs);
            draw.Send(JsonUtility.ToJson(message));
        }

        private static double MapAudioTimestamp(long ticks, out double uncertaintyMs)
        {
            // Relate the audio-thread clock to the same monotonic clock as the DataChannel probes.
            long before = Stopwatch.GetTimestamp();
            double unityMs = Time.realtimeSinceStartupAsDouble * 1000.0;
            long after = Stopwatch.GetTimestamp();
            double halfInterval = (after - before) * 0.5;
            double millisecondsPerTick = 1000.0 / Stopwatch.Frequency;
            uncertaintyMs = halfInterval * millisecondsPerTick;
            return unityMs + (ticks - before - halfInterval) * millisecondsPerTick;
        }

        private IEnumerator PollRelay()
        {
            var interval = new WaitForSecondsRealtime(0.25f);
            int? generation = null;
            string attemptedOffer = null;
            bool? reachable = null;

            while (true)
            {
                SignalState state = null;
                using (var request = UnityWebRequest.Get(Relay + "/api/state"))
                {
                    activeRequest = request;
                    request.timeout = RequestTimeoutSeconds;
                    yield return request.SendWebRequest();
                    activeRequest = null;

                    if (request.result == UnityWebRequest.Result.Success)
                    {
                        if (reachable != true)
                            Debug.Log($"{LogPrefix} Local signaling reachable.");

                        reachable = true;
                        try
                        {
                            state = JsonUtility.FromJson<SignalState>(request.downloadHandler.text);
                        }
                        catch (ArgumentException error)
                        {
                            Debug.LogWarning($"{LogPrefix} Invalid relay JSON: {error.Message}");
                        }
                    }
                    else
                    {
                        if (reachable != false)
                            Debug.LogWarning($"{LogPrefix} Relay GET failed ({request.responseCode}): {request.error}");

                        reachable = false;
                    }
                }

                if (state != null)
                {
                    if (generation != state.generation || string.IsNullOrEmpty(state.offer))
                    {
                        ReleaseSession();
                        generation = state.generation;
                        attemptedOffer = null;
                    }

                    if (!string.IsNullOrEmpty(state.offer) && string.IsNullOrEmpty(state.answer) &&
                        state.offer != attemptedOffer)
                    {
                        attemptedOffer = state.offer;
                        yield return AnswerOffer(state);
                    }
                }

                yield return interval;
            }
        }

        private IEnumerator AnswerOffer(SignalState state, bool productRoom = false)
        {
            ReleaseSession(productRoom);
            Debug.Log($"{LogPrefix} Received browser offer for generation {state.generation}.");

            bool published = false;
            try
            {
                var remote = SetOffer(state.offer);
                if (remote == null)
                    yield break;

                yield return remote;
                if (remote.IsError)
                {
                    Debug.LogWarning($"{LogPrefix} SetRemoteDescription failed: {remote.Error.message}");
                    yield break;
                }

                if (!AttachVideo())
                    yield break;

                var answer = peer.CreateAnswer();
                yield return answer;
                if (answer.IsError)
                {
                    Debug.LogWarning($"{LogPrefix} CreateAnswer failed: {answer.Error.message}");
                    yield break;
                }

                var description = answer.Desc;
                var local = peer.SetLocalDescription(ref description);
                yield return local;
                if (local.IsError)
                {
                    Debug.LogWarning($"{LogPrefix} SetLocalDescription failed: {local.Error.message}");
                    yield break;
                }

                float deadline = Time.realtimeSinceStartup + IceTimeoutSeconds;
                while (peer.GatheringState != RTCIceGatheringState.Complete && Time.realtimeSinceStartup < deadline)
                    yield return null;

                if (peer.GatheringState != RTCIceGatheringState.Complete)
                {
                    Debug.LogWarning($"{LogPrefix} ICE gathering did not complete.");
                    yield break;
                }

                string sdp = peer.LocalDescription.sdp;
                if (string.IsNullOrEmpty(sdp) || !sdp.Contains("a=candidate:"))
                {
                    Debug.LogWarning($"{LogPrefix} ICE completed without a local candidate.");
                    yield break;
                }

                using var request = productRoom ? MakeRoomAnswer(state.generation, sdp) : MakeSpikeAnswer(state.generation, sdp);
                activeRequest = request;
                yield return request.SendWebRequest();
                activeRequest = null;

                published = request.result == UnityWebRequest.Result.Success;
                if (published)
                    Debug.Log($"{LogPrefix} Answer published with ICE candidates for generation {state.generation}.");
                else
                    Debug.LogWarning($"{LogPrefix} Relay POST failed ({request.responseCode}): {request.error}");
            }
            finally
            {
                if (!published)
                    ReleaseSession(productRoom);
            }
        }

        private static UnityWebRequest MakeSpikeAnswer(int generation, string sdp)
        {
            var payload = new SignalAnswer { generation = generation, sdp = sdp };
            var request = new UnityWebRequest(Relay + "/api/answer", "POST")
            {
                uploadHandler = new UploadHandlerRaw(Encoding.UTF8.GetBytes(JsonUtility.ToJson(payload))),
                downloadHandler = new DownloadHandlerBuffer(),
                timeout = RequestTimeoutSeconds
            };
            request.SetRequestHeader("Content-Type", "application/json");
            return request;
        }

        private RTCSetSessionDescriptionAsyncOperation SetOffer(string sdp)
        {
            try
            {
                var configuration = new RTCConfiguration { iceServers = Array.Empty<RTCIceServer>() };
                peer = new RTCPeerConnection(ref configuration);
                peer.OnConnectionStateChange = state => Debug.Log($"{LogPrefix} Peer connection: {state}.");
                peer.OnDataChannel = SetDrawChannel;
                peer.OnTrack = ReceiveTrack;

                var offer = new RTCSessionDescription { type = RTCSdpType.Offer, sdp = sdp };
                return peer.SetRemoteDescription(ref offer);
            }
            catch (Exception error)
            {
                Debug.LogWarning($"{LogPrefix} Could not create the peer or set the offer: {error.Message}");
                return null;
            }
        }

        private bool AttachVideo()
        {
            var source = Camera.main;
            if (source == null)
            {
                Debug.LogWarning($"{LogPrefix} Scene has no MainCamera to capture.");
                return false;
            }

            try
            {
                if (captureCamera == null)
                {
                    int width = lowResolution ? DefaultWidth / 2 : DefaultWidth;
                    int height = lowResolution ? DefaultHeight / 2 : DefaultHeight;
                    var format = WebRTC.GetSupportedGraphicsFormat(SystemInfo.graphicsDeviceType);
                    texture = new RenderTexture(width, height, 24, format) { name = "LinkVR Spike Video" };
                    if (!texture.Create())
                    {
                        Debug.LogWarning($"{LogPrefix} Could not create the video render texture ({format}).");
                        return false;
                    }

                    var capture = new GameObject("LinkVR Monocular Capture Camera");
                    capture.transform.SetParent(source.transform, false);
                    captureCamera = capture.AddComponent<Camera>();
                    captureCamera.CopyFrom(source);
                    captureCamera.stereoTargetEye = StereoTargetEyeMask.None;
                    captureCamera.targetTexture = texture;
                    captureCamera.rect = new Rect(0f, 0f, 1f, 1f);
                    captureCamera.aspect = (float)width / height;
                    captureCamera.allowHDR = false;
                    captureCamera.allowMSAA = false;
                    captureCamera.ResetProjectionMatrix();
                    if (roomMode)
                        captureCamera.cullingMask &= ~LayerMask.GetMask("UI");
                    var cameraData = captureCamera.GetUniversalAdditionalCameraData();
                    cameraData.allowXRRendering = false;
                    cameraData.renderPostProcessing = false;

                    var unlit = Resources.Load<Material>("LinkVrSpikeUnlit");
                    if (unlit == null || unlit.shader == null || !unlit.shader.isSupported)
                        throw new InvalidOperationException("The retained URP Unlit material is unavailable.");

                    anchor = new SpikeAnchor();
                    anchor.Initialize(captureCamera, source.transform, unlit, frameDiagnostics, latencyDiagnostics);
                }

                CreateVoiceBadge(source);
                captureCamera.enabled = true;
                video = new VideoStreamTrack(texture);
                peer.AddTrack(video);
                Debug.Log($"{LogPrefix} Attached {texture.width}x{texture.height} camera video ({texture.graphicsFormat}).");
                return true;
            }
            catch (Exception error)
            {
                Debug.LogWarning($"{LogPrefix} Could not attach camera video: {error.Message}");
                return false;
            }
        }

        private void SetDrawChannel(RTCDataChannel channel)
        {
            if (channel.Label != "draw" || draw != null)
            {
                channel.Close();
                channel.Dispose();
                return;
            }

            draw = channel;
            Debug.Log($"{LogPrefix} Received draw channel ({channel.ReadyState}).");
            channel.OnOpen = () => Debug.Log($"{LogPrefix} Draw channel open.");
            channel.OnClose = () =>
            {
                anchor?.CancelActiveGesture();
                if (roomMode)
                    roomDrawClosed = true;
            };
            channel.OnMessage = bytes =>
            {
                if (bytes.Length == 0 || bytes.Length > 8192 || channel.ReadyState != RTCDataChannelState.Open)
                    return;

                string message = Encoding.UTF8.GetString(bytes);
                if (message == "ping")
                {
                    channel.Send("pong");
                    Debug.Log($"{LogPrefix} Draw ping received and pong sent.");
                    return;
                }

                const string clockPrefix = "clock:";
                if ((latencyDiagnostics || audioDiagnostics) && message.StartsWith(clockPrefix, StringComparison.Ordinal))
                {
                    double receiveMs = Time.realtimeSinceStartupAsDouble * 1000.0;
                    if (int.TryParse(message.Substring(clockPrefix.Length), out int id) && id > 0)
                    {
                        var probe = new ClockProbe { id = id, receiveMs = receiveMs };
                        probe.sendMs = Time.realtimeSinceStartupAsDouble * 1000.0;
                        channel.Send(JsonUtility.ToJson(probe));
                    }

                    return;
                }

                const string audioTestPrefix = "audio-test:";
                if (voiceProbe != null && message.StartsWith(audioTestPrefix, StringComparison.Ordinal))
                {
                    if (int.TryParse(message.Substring(audioTestPrefix.Length), out int id))
                        voiceProbe.Request(id);
                    return;
                }

                string result = anchor?.Receive(message);
                if (result != null)
                    channel.Send(result);
            };
        }

        private void ReceiveTrack(RTCTrackEvent incoming)
        {
            if (incoming.Track is not AudioStreamTrack track || remoteAudio != null)
                return;

            remoteAudio = track;
            var playback = new GameObject("LinkVR Remote Audio");
            playback.transform.SetParent(transform, false);
            audioSource = playback.AddComponent<AudioSource>();
            audioSource.playOnAwake = false;
            audioSource.loop = true;
            audioSource.spatialBlend = 0f;
            audioPulseDetector = new AudioPulseDetector(audioDiagnostics);
            if (androidAudioTrack)
                nativeVoice = AndroidVoicePlayback.TryCreate();
            if (apkAudioProbe && audioDiagnostics)
                voiceProbe = new ApkVoiceProbe();
            track.onReceived += OnRemoteAudio;
            if (audioDiagnostics)
                Debug.Log($"{LogPrefix} Audio pulse diagnostics observe the Unity playback DSP buffer.");

            audioSource.SetTrack(track);
            audioSource.Play();
            Debug.Log($"{LogPrefix} Remote audio track attached to Unity playback.");
        }

        private void OnRemoteAudio(float[] data, int channels, int sampleRate)
        {
            var probe = Volatile.Read(ref voiceProbe);
            long firstSampleTicks = 0;
            int pulseId = probe?.Render(data, channels, sampleRate, out firstSampleTicks) ?? 0;
            bool playedByAndroid = Volatile.Read(ref nativeVoice)?.Queue(data, channels, sampleRate) == true;
            Volatile.Read(ref audioPulseDetector)?.Observe(data, channels, sampleRate, playedByAndroid);

            if (pulseId > 0)
                probe.Report(pulseId, firstSampleTicks, playedByAndroid, 1000f * data.Length / channels / sampleRate);

            // WebRTC fills Unity's filter buffer in place. Keep its clock running while bypassing its output.
            if (playedByAndroid)
                Array.Clear(data, 0, data.Length);
        }

        private void CreateVoiceBadge(Camera source)
        {
            int layer = LayerMask.NameToLayer("UI");
            Font font = Resources.GetBuiltinResource<Font>("LegacyRuntime.ttf");
            if (layer < 0 || font == null)
            {
                Debug.LogWarning($"{LogPrefix} Voice activity badge needs the built-in UI layer and font.");
                return;
            }

            captureCamera.cullingMask &= ~(1 << layer);
            voiceBadge = new GameObject("LinkVR Voice Activity", typeof(RectTransform), typeof(Canvas)) { layer = layer };
            voiceBadge.SetActive(false);
            var canvas = voiceBadge.GetComponent<Canvas>();
            canvas.renderMode = RenderMode.WorldSpace;
            canvas.worldCamera = source;
            var rect = (RectTransform)voiceBadge.transform;
            rect.SetParent(source.transform, false);
            rect.sizeDelta = new Vector2(420f, 90f);
            rect.localPosition = new Vector3(0.36f, 0.43f, 1.25f);
            rect.localScale = Vector3.one * 0.0008f;

            CreateBadgeImage(rect, "Background", new Color32(17, 30, 39, 248), Vector2.zero, Vector2.one);
            CreateBadgeImage(rect, "Voice activity accent", new Color32(68, 231, 207, 255),
                new Vector2(0.04f, 0.19f), new Vector2(0.083f, 0.81f));

            var textObject = new GameObject("Voice activity label", typeof(RectTransform), typeof(Text)) { layer = layer };
            var textRect = (RectTransform)textObject.transform;
            textRect.SetParent(rect, false);
            textRect.anchorMin = new Vector2(0.13f, 0f);
            textRect.anchorMax = new Vector2(0.97f, 1f);
            textRect.offsetMin = textRect.offsetMax = Vector2.zero;
            var text = textObject.GetComponent<Text>();
            text.font = font;
            text.text = "Voz del experto";
            text.fontSize = 42;
            text.fontStyle = FontStyle.Bold;
            text.color = new Color32(246, 251, 251, 255);
            text.alignment = TextAnchor.MiddleLeft;
            text.horizontalOverflow = HorizontalWrapMode.Overflow;
            text.raycastTarget = false;
        }

        private static void CreateBadgeImage(RectTransform parent, string name, Color color, Vector2 anchorMin, Vector2 anchorMax)
        {
            var child = new GameObject(name, typeof(RectTransform), typeof(Image)) { layer = parent.gameObject.layer };
            var rect = (RectTransform)child.transform;
            rect.SetParent(parent, false);
            rect.anchorMin = anchorMin;
            rect.anchorMax = anchorMax;
            rect.offsetMin = rect.offsetMax = Vector2.zero;
            var image = child.GetComponent<Image>();
            image.color = color;
            image.raycastTarget = false;
        }

        private void ReleaseSession(bool keepCapture = false)
        {
            heardAudio = false;
            reportedVoiceActivity = null;
            reportedAudioProbeReady = false;
            if (voiceBadge != null)
            {
                voiceBadge.SetActive(false);
                Destroy(voiceBadge);
                voiceBadge = null;
            }

            if (remoteAudio != null)
                remoteAudio.onReceived -= OnRemoteAudio;

            Volatile.Write(ref audioPulseDetector, null);
            Volatile.Write(ref voiceProbe, null);

            if (draw != null)
            {
                draw.OnMessage = null;
                draw.OnOpen = null;
                draw.OnClose = null;
                draw.Close();
                draw.Dispose();
                draw = null;
            }

            if (audioSource != null)
            {
                audioSource.Stop();
                Destroy(audioSource.gameObject);
                audioSource = null;
            }

            Interlocked.Exchange(ref nativeVoice, null)?.Dispose();

            if (peer != null)
            {
                peer.OnDataChannel = null;
                peer.OnTrack = null;
                peer.OnConnectionStateChange = null;
                peer.Close();
                peer.Dispose();
                peer = null;
            }

            video?.Dispose();
            video = null;
            remoteAudio?.Dispose();
            remoteAudio = null;

            if (keepCapture && anchor != null && captureCamera != null && texture != null)
            {
                anchor.CancelActiveGesture();
                captureCamera.enabled = false;
                return;
            }

            anchor?.Dispose();
            anchor = null;

            if (captureCamera != null)
            {
                captureCamera.enabled = false;
                captureCamera.targetTexture = null;
                Destroy(captureCamera.gameObject);
                captureCamera = null;
            }

            if (texture != null)
            {
                texture.Release();
                Destroy(texture);
                texture = null;
            }
        }

        private void OnDestroy()
        {
            roomRequest?.Abort();
            activeRequest?.Abort();
            StopAllCoroutines();
            roomRequest?.Dispose();
            roomRequest = null;
            activeRequest?.Dispose();
            activeRequest = null;
            roomPanel?.Dispose();
            ReleaseSession();
        }
    }
}
#endif
