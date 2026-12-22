using System.Runtime.InteropServices;

namespace LinkVr.AudioHost;

internal static class WavePlayback
{
    public static void Play(string path, Endpoint speaker)
    {
        (WaveFormat format, byte[] pcm) = ReadPcm(path);
        Native.Check(speaker.Device.Activate(Native.AudioClientId, 23, IntPtr.Zero, out object instance),
            $"Activate Windows playback endpoint {speaker.Name}");
        var client = (IAudioClient)instance;
        var formatPointer = Marshal.AllocHGlobal(Marshal.SizeOf<WaveFormat>());
        try
        {
            Marshal.StructureToPtr(format, formatPointer, false);
            Native.Check(client.Initialize(0, Native.EventCallback | Native.ConvertPcm, 0, 0, formatPointer, IntPtr.Zero),
                $"Initialize playback on {speaker.Name}");
            using var ready = new AutoResetEvent(false);
            Native.Check(client.SetEventHandle(ready.SafeWaitHandle.DangerousGetHandle()), "Configure playback buffer wake-up");
            Native.Check(client.GetBufferSize(out uint bufferFrames), "Read playback buffer size");
            Native.Check(client.GetService(typeof(IAudioRenderClient).GUID, out object render), "Open WASAPI render client");
            var renderer = (IAudioRenderClient)render;
            try
            {
                int offset = Fill(renderer, pcm, 0, bufferFrames, format.BlockAlign);
                long startQpc = Program.Qpc100ns();
                Native.Check(client.Start(), $"Start playback on {speaker.Name}");
                try
                {
                    Program.Write(new { type = "playback-start", speaker = speaker.Name, endpointId = speaker.Id,
                        durationMs = pcm.Length * 1000.0 / format.AverageBytes, qpc100ns = startQpc });
                    while (true)
                    {
                        if (!ready.WaitOne(TimeSpan.FromSeconds(3)))
                            throw new TimeoutException($"Windows stopped delivering playback buffer events from {speaker.Name}.");
                        Native.Check(client.GetCurrentPadding(out uint padding), "Read current playback buffer usage");
                        if (offset == pcm.Length && padding == 0)
                            break;
                        offset = Fill(renderer, pcm, offset, bufferFrames - padding, format.BlockAlign);
                    }
                    Program.Write(new { type = "playback-ended", speaker = speaker.Name, qpc100ns = Program.Qpc100ns() });
                }
                finally
                {
                    client.Stop();
                }
            }
            finally
            {
                Marshal.ReleaseComObject(renderer);
            }
        }
        finally
        {
            Marshal.FreeHGlobal(formatPointer);
            Marshal.ReleaseComObject(client);
        }
    }

    private static int Fill(IAudioRenderClient renderer, byte[] pcm, int offset, uint freeFrames, ushort align)
    {
        uint frames = Math.Min(freeFrames, (uint)(pcm.Length - offset) / align);
        if (frames == 0)
            return offset;
        Native.Check(renderer.GetBuffer(frames, out IntPtr target), "Reserve playback buffer");
        int bytes = checked((int)frames * align);
        Marshal.Copy(pcm, offset, target, bytes);
        Native.Check(renderer.ReleaseBuffer(frames, 0), "Submit playback samples");
        return offset + bytes;
    }

    private static (WaveFormat Format, byte[] Pcm) ReadPcm(string path)
    {
        using var reader = new BinaryReader(File.OpenRead(path));
        if (reader.ReadUInt32() != 0x46464952)
            throw new InvalidDataException("The playback source is not a RIFF WAV file.");
        reader.ReadUInt32();
        if (reader.ReadUInt32() != 0x45564157)
            throw new InvalidDataException("The playback source is not a WAVE stream.");

        WaveFormat format = default;
        byte[]? pcm = null;
        Stream input = reader.BaseStream;
        while (input.Position + 8 <= input.Length)
        {
            uint chunk = reader.ReadUInt32();
            uint length = reader.ReadUInt32();
            long next = input.Position + length;
            if (next > input.Length)
                throw new InvalidDataException("The playback source contains a truncated WAV chunk.");
            if (chunk == 0x20746D66 && length >= 16)
            {
                format = new WaveFormat { Tag = reader.ReadUInt16(), Channels = reader.ReadUInt16(), Rate = reader.ReadUInt32(),
                    AverageBytes = reader.ReadUInt32(), BlockAlign = reader.ReadUInt16(), Bits = reader.ReadUInt16() };
            }
            if (chunk == 0x61746164 && length is > 0 and <= 128_000_000)
                pcm = reader.ReadBytes((int)length);
            if (format.Tag != 0 && pcm is not null)
                break;
            input.Position = next + (length & 1);
        }

        if (pcm is null || format.Tag != 1 || format.Bits != 16 || format.Channels is < 1 or > 2
            || format.Rate is < 8000 or > 192000 || format.BlockAlign != format.Channels * 2
            || format.AverageBytes != format.Rate * format.BlockAlign || pcm.Length % format.BlockAlign != 0)
            throw new InvalidDataException("Supply a 16-bit PCM mono/stereo WAV (8–192 kHz, below 128 MB).");
        return (format, pcm);
    }
}
