using System.Runtime.InteropServices;

namespace LinkVr.AudioHost;

internal sealed class AudioCapture : IDisposable
{
    private const uint Loopback = 0x00020000;
    private const uint Discontinuity = 0x1;
    private const uint Silent = 0x2;
    private const uint TimestampError = 0x4;

    private readonly IAudioClient client;
    private readonly IAudioCaptureClient reader;
    private readonly PulseDetector detector;
    private readonly WaveFormat format;
    private readonly bool useFloat;
    private readonly string stream;
    private bool started;

    public AutoResetEvent Ready { get; } = new(false);
    public uint SampleRate => format.Rate;
    public long Frames { get; private set; }
    public int TimestampErrors { get; private set; }
    public int Discontinuities { get; private set; }
    public double PeakRms => detector.PeakRms;
    public double PeakToneRms => detector.PeakToneRms;

    private AudioCapture(string stream, IAudioClient client, IntPtr waveFormat, uint flags, Program.Options options,
        Action<string, long, double, double> onPulse)
    {
        this.client = client;
        this.stream = stream;
        try
        {
            format = Marshal.PtrToStructure<WaveFormat>(waveFormat);
            ushort encoding = format.Tag;
            if (format.Tag == 0xFFFE && format.ExtraBytes >= 22)
                encoding = unchecked((ushort)Marshal.ReadInt32(waveFormat, 24));
            useFloat = encoding == 3 && format.Bits == 32;
            bool usePcm = encoding == 1 && format.Bits is 16 or 24 or 32;
            if ((!usePcm && !useFloat) || format.Channels == 0 || format.Rate == 0
                || format.BlockAlign != format.Channels * (format.Bits / 8))
                throw new NotSupportedException($"{stream} reported unsupported audio format {encoding}/{format.Bits}-bit/{format.Channels} channels.");

            detector = new PulseDetector(stream, format.Rate, options.Frequency, options.MinimumRms, onPulse);
            Native.Check(client.Initialize(0, flags | Native.EventCallback, 0, 0, waveFormat, IntPtr.Zero),
                $"Initialize {stream} WASAPI capture stream");
            Native.Check(client.SetEventHandle(Ready.SafeWaitHandle.DangerousGetHandle()), $"Set {stream} WASAPI capture event");
            Native.Check(client.GetService(Native.CaptureClientId, out object service), $"Get {stream} WASAPI capture client");
            reader = (IAudioCaptureClient)service;
        }
        catch
        {
            Ready.Dispose();
            throw;
        }
    }

    public static AudioCapture OpenMicrophone(Endpoint endpoint, Program.Options options, Action<string, long, double, double> onPulse)
    {
        Native.Check(endpoint.Device.Activate(Native.AudioClientId, 23, IntPtr.Zero, out object instance),
            $"Activate physical microphone {endpoint.Name}");
        var client = (IAudioClient)instance;
        IntPtr format = IntPtr.Zero;
        try
        {
            Native.Check(client.GetMixFormat(out format), $"Read {endpoint.Name} capture format");
            return new AudioCapture("mic", client, format, 0, options, onPulse);
        }
        catch
        {
            Marshal.ReleaseComObject(client);
            throw;
        }
        finally
        {
            if (format != IntPtr.Zero)
                Marshal.FreeCoTaskMem(format);
        }
    }

    public static AudioCapture OpenProcess(int pid, Program.Options options, Action<string, long, double, double> onPulse)
    {
        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 20348) || IntPtr.Size != 8)
            throw new PlatformNotSupportedException("PICO process audio loopback needs 64-bit Windows build 20348 or newer.");

        IntPtr activationData = Marshal.AllocHGlobal(Marshal.SizeOf<ProcessActivation>());
        IntPtr format = Marshal.AllocHGlobal(Marshal.SizeOf<WaveFormat>());
        IAudioClient? client = null;
        try
        {
            var request = new ProcessActivation { Type = 1, ProcessId = (uint)pid, Mode = 0 };
            Marshal.StructureToPtr(request, activationData, false);
            var activation = new PropertyVariant { Type = 65, BlobLength = (uint)Marshal.SizeOf<ProcessActivation>(), BlobPointer = activationData };
            var completion = new AudioInterfaceCompletion();
            Native.Check(Native.ActivateAudioInterfaceAsync(@"VAD\Process_Loopback", Native.AudioClientId, activation, completion, out IAudioInterfaceOperation operation),
                $"Request isolated Windows process loopback for PICO PID {pid}");
            try
            {
                client = completion.Result.WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult();
            }
            catch (TimeoutException)
            {
                throw new TimeoutException($"Windows did not activate isolated process loopback for PICO PID {pid} within 10 seconds.");
            }
            finally
            {
                Marshal.ReleaseComObject(operation);
            }

            var pcm = new WaveFormat { Tag = 1, Channels = 2, Rate = 44100, AverageBytes = 176400, BlockAlign = 4, Bits = 16 };
            Marshal.StructureToPtr(pcm, format, false);
            return new AudioCapture("pico", client, format, Loopback | Native.ConvertPcm, options, onPulse);
        }
        catch
        {
            if (client is not null)
                Marshal.ReleaseComObject(client);
            throw;
        }
        finally
        {
            Marshal.FreeHGlobal(format);
            Marshal.FreeHGlobal(activationData);
        }
    }

    public void Start()
    {
        Native.Check(client.Start(), $"Start {stream} WASAPI capture");
        started = true;
    }

    public void Drain()
    {
        while (true)
        {
            Native.Check(reader.GetNextPacketSize(out uint available), $"Read {stream} WASAPI packet size");
            if (available == 0)
                return;
            Native.Check(reader.GetBuffer(out IntPtr buffer, out uint frames, out uint flags, out _, out ulong qpc),
                $"Read {stream} WASAPI audio packet");
            if (frames == 0)
                return;
            try
            {
                Frames += frames;
                if ((flags & Discontinuity) != 0)
                {
                    Discontinuities++;
                    detector.Reset();
                }
                if (qpc == 0 || (flags & TimestampError) != 0)
                {
                    TimestampErrors++;
                    detector.Reset();
                    continue;
                }
                Consume(buffer, frames, flags, qpc);
            }
            finally
            {
                Native.Check(reader.ReleaseBuffer(frames), $"Release {stream} WASAPI packet");
            }
        }
    }

    private unsafe void Consume(IntPtr buffer, uint frames, uint flags, ulong qpc)
    {
        bool silent = (flags & Silent) != 0;
        byte* data = (byte*)buffer;
        int bytesPerSample = format.Bits / 8;
        for (int index = 0; index < frames; index++)
        {
            double value = 0;
            if (!silent)
            {
                byte* frame = data + index * format.BlockAlign;
                for (int channel = 0; channel < format.Channels; channel++)
                {
                    byte* sample = frame + channel * bytesPerSample;
                    value += useFloat ? *(float*)sample : bytesPerSample switch
                    {
                        2 => *(short*)sample / 32768.0,
                        3 => ((sample[0] << 8) | (sample[1] << 16) | (sample[2] << 24)) / 2147483648.0,
                        _ => *(int*)sample / 2147483648.0,
                    };
                }
                value /= format.Channels;
            }
            detector.Add(double.IsFinite(value) ? value : 0, checked((long)(qpc + (ulong)index * 10_000_000UL / format.Rate)));
        }
    }

    public void Dispose()
    {
        if (started)
            client.Stop();
        Marshal.ReleaseComObject(reader);
        Marshal.ReleaseComObject(client);
        Ready.Dispose();
    }
}
