#if LINKVR_WEBRTC_SPIKE
using System;
using System.Threading;
using UnityEngine;
using Stopwatch = System.Diagnostics.Stopwatch;

namespace LinkVr.Spike
{
    internal sealed class AndroidVoicePlayback : IDisposable
    {
        private const int Channels = 2;
        private const int QueueFrames = 2048;
        private const int WriteFrames = 240;
        private const string LogPrefix = "[LinkVR Spike]";

        private readonly AndroidJavaObject track;
        private readonly int outputRate;
        private readonly short[] queue = new short[QueueFrames * Channels];
        private readonly Thread writer;
        private int running = 1;
        private int trackReleased;
        private int writeFrame;
        private int readFrame;
        private int droppedFrames;
        private int maxQueuedFrames;
        private int inputRate;
        private int phase;
        private float lastLeft;
        private float lastRight;
        private string stats;

        private AndroidVoicePlayback(AndroidJavaObject track)
        {
            this.track = track;
            outputRate = track.Call<int>("getSampleRate");
            if (outputRate <= 0)
                throw new InvalidOperationException("Android AudioTrack returned an invalid sample rate.");
            writer = new Thread(WriteAudio) { Name = "LinkVR audio output", IsBackground = true };
            writer.Start();
        }

        public static AndroidVoicePlayback TryCreate()
        {
#if UNITY_ANDROID && !UNITY_EDITOR
            AndroidJavaObject nativeTrack = null;
            try
            {
                using var player = new AndroidJavaClass("com.unity3d.player.UnityPlayer");
                using var activity = player.GetStatic<AndroidJavaObject>("currentActivity");
                nativeTrack = new AndroidJavaObject("com.linkvr.spike.LinkVrAudioTrack", activity);
                return new AndroidVoicePlayback(nativeTrack);
            }
            catch (Exception error)
            {
                if (nativeTrack != null)
                {
                    try { nativeTrack.Call("close"); }
                    catch (AndroidJavaException) { }
                    nativeTrack.Dispose();
                }
                Debug.LogWarning($"{LogPrefix} Android voice output unavailable: {error.Message}");
            }
#endif
            return null;
        }

        // Single producer: WebRTC's Unity audio callback. The writer is the only consumer.
        // True means the caller should zero this Unity DSP block, including on queue overflow.
        public bool Queue(float[] data, int channels, int sampleRate)
        {
            if (Volatile.Read(ref running) == 0 || sampleRate < 8000 || channels < 1)
                return false;

            int start = writeFrame;
            int next = start;
            int read = Volatile.Read(ref readFrame);
            int dropped = 0;
            bool havePrevious = inputRate == sampleRate;
            inputRate = sampleRate;
            if (!havePrevious)
                phase = 0;

            for (int index = 0; index + channels <= data.Length; index += channels)
            {
                float left = data[index];
                float right = channels == 1 ? left : data[index + 1];
                if (sampleRate == outputRate)
                {
                    Append(left, right, read, ref next, ref dropped);
                }
                else if (havePrevious)
                {
                    // Carry the fractional source position across DSP blocks when rates differ.
                    while (phase < outputRate)
                    {
                        float fraction = (float)phase / outputRate;
                        Append(lastLeft + (left - lastLeft) * fraction, lastRight + (right - lastRight) * fraction,
                            read, ref next, ref dropped);
                        phase += sampleRate;
                    }
                    phase -= outputRate;
                }
                lastLeft = left;
                lastRight = right;
                havePrevious = true;
            }

            Volatile.Write(ref droppedFrames, droppedFrames + dropped);
            Volatile.Write(ref maxQueuedFrames, Math.Max(maxQueuedFrames, next - read));
            Volatile.Write(ref writeFrame, next);
            return Volatile.Read(ref running) != 0;
        }

        private void Append(float left, float right, int read, ref int next, ref int dropped)
        {
            if (next - read >= QueueFrames)
            {
                dropped++;
                return;
            }

            int offset = (next & (QueueFrames - 1)) * Channels;
            queue[offset] = ToPcm16(left);
            queue[offset + 1] = ToPcm16(right);
            next++;
        }

        private static short ToPcm16(float sample)
        {
            if (float.IsNaN(sample))
                return 0;
            return (short)Math.Min(32767f, Math.Max(-32768f, sample * 32768f));
        }

        private void WriteAudio()
        {
            bool attached = AndroidJNI.AttachCurrentThread() == 0;
            if (!attached)
            {
                Volatile.Write(ref running, 0);
                Volatile.Write(ref stats, "Android voice output could not attach its JNI writer.");
                return;
            }

            try
            {
                track.Call("setWriterPriority");
                var packet = new short[WriteFrames * Channels];
                var timer = Stopwatch.StartNew();
                long nextStatsMs = 0;
                long writtenFrames = 0;
                while (Volatile.Read(ref running) != 0)
                {
                    int read = readFrame;
                    int available = Volatile.Read(ref writeFrame) - read;
                    int frames = Math.Min(WriteFrames, available);
                    int written = 0;
                    if (frames > 0)
                    {
                        int offset = read & (QueueFrames - 1);
                        int first = Math.Min(frames, QueueFrames - offset);
                        Array.Copy(queue, offset * Channels, packet, 0, first * Channels);
                        Array.Copy(queue, 0, packet, first * Channels, (frames - first) * Channels);
                        written = track.Call<int>("write", packet, frames);
                        if (written < 0 || written > frames)
                            throw new InvalidOperationException($"Android AudioTrack write returned {written}.");
                        writtenFrames += written;
                        Volatile.Write(ref readFrame, read + written);
                    }

                    long elapsedMs = timer.ElapsedMilliseconds;
                    if (elapsedMs >= nextStatsMs)
                    {
                        string native = track.Call<string>("getStats");
                        Volatile.Write(ref stats, $"{native}, writtenFrames={writtenFrames}, " +
                            $"queuedFrames={available - written}, queuePeak={Volatile.Read(ref maxQueuedFrames)}, " +
                            $"queueCapacity={QueueFrames}, droppedFrames={Volatile.Read(ref droppedFrames)}");
                        nextStatsMs = elapsedMs + 1000;
                    }
                    if (written == 0)
                        Thread.Sleep(2);
                }
            }
            catch (Exception error)
            {
                Volatile.Write(ref running, 0);
                Volatile.Write(ref stats, $"Android voice output failed: {error.Message}");
            }
            finally
            {
                ReleaseTrack();
                AndroidJNI.DetachCurrentThread();
            }
        }

        public string TakeStats() => Interlocked.Exchange(ref stats, null);

        public void Dispose()
        {
            Volatile.Write(ref running, 0);
            if (writer.Join(200))
                ReleaseTrack(); // Also releases on the Unity thread if attaching the writer failed.
            else
                Debug.LogWarning($"{LogPrefix} Android voice writer is still closing.");
        }

        private void ReleaseTrack()
        {
            if (Interlocked.Exchange(ref trackReleased, 1) != 0)
                return;
            try { track.Call("close"); }
            catch (AndroidJavaException) { }
            track.Dispose();
        }
    }
}
#endif
