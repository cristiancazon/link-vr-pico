using System.Runtime.InteropServices;

namespace LinkVr.AudioHost;

internal static partial class Native
{
    internal const uint EventCallback = 0x00040000;
    internal const uint ConvertPcm = 0x80000000 | 0x08000000;
    internal static readonly Guid AudioClientId = typeof(IAudioClient).GUID;
    internal static readonly Guid CaptureClientId = typeof(IAudioCaptureClient).GUID;

    [DllImport("ole32.dll")]
    internal static extern int CoInitializeEx(IntPtr reserved, uint apartmentType);

    [DllImport("ole32.dll")]
    internal static extern void CoUninitialize();

    [DllImport("ole32.dll")]
    internal static extern int PropVariantClear(ref PropertyVariant value);

    [DllImport("Mmdevapi.dll", ExactSpelling = true)]
    internal static extern int ActivateAudioInterfaceAsync(
        [MarshalAs(UnmanagedType.LPWStr)] string devicePath, in Guid interfaceId,
        in PropertyVariant activationParams, IAudioInterfaceCompletion completion, out IAudioInterfaceOperation operation);

    internal static void Check(int result, string operation)
    {
        if (result < 0)
        {
            string detail = Marshal.GetExceptionForHR(result)?.Message ?? "No error description available.";
            throw new COMException($"{operation} (0x{result:X8}): {detail}", result);
        }
    }
}

internal sealed class ComApartment : IDisposable
{
    public ComApartment() => Native.Check(Native.CoInitializeEx(IntPtr.Zero, 0), "Initialize multithreaded COM audio client");
    public void Dispose() => Native.CoUninitialize();
}

internal sealed class EndpointCollection : IDisposable
{
    private readonly IMMDeviceEnumerator enumerator = (IMMDeviceEnumerator)Activator.CreateInstance(
        Type.GetTypeFromCLSID(new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E"), throwOnError: true)!)!;

    public IEnumerable<Endpoint> Active(bool capture)
    {
        string kind = capture ? "microphone" : "playback";
        Native.Check(enumerator.EnumAudioEndpoints(capture ? 1 : 0, 1, out IMMDeviceCollection endpoints), $"Enumerate active Windows {kind} endpoints");
        try
        {
            Native.Check(endpoints.GetCount(out uint count), $"Count active Windows {kind} endpoints");
            for (uint index = 0; index < count; index++)
            {
                Native.Check(endpoints.Item(index, out IMMDevice device), $"Read Windows {kind} endpoint");
                yield return new Endpoint(device);
            }
        }
        finally
        {
            Marshal.ReleaseComObject(endpoints);
        }
    }

    public Endpoint Select(bool capture, string? name)
    {
        string kind = capture ? "microphone" : "speaker";
        if (name is null)
        {
            Native.Check(enumerator.GetDefaultAudioEndpoint(capture ? 1 : 0, 0, out IMMDevice defaultDevice),
                $"Open the Windows default {kind} endpoint");
            return new Endpoint(defaultDevice);
        }

        Endpoint? selected = null;
        try
        {
            foreach (Endpoint endpoint in Active(capture))
            {
                if (!endpoint.Name.Contains(name, StringComparison.OrdinalIgnoreCase)
                    && !endpoint.Id.Equals(name, StringComparison.OrdinalIgnoreCase))
                {
                    endpoint.Dispose();
                    continue;
                }
                if (selected is not null)
                {
                    endpoint.Dispose();
                    throw new ArgumentException($"More than one {kind} matches '{name}'. List endpoints and pass an exact endpoint ID.");
                }
                selected = endpoint;
            }
            return selected ?? throw new ArgumentException($"No active Windows {kind} matches '{name}'. Use --list to check the device.");
        }
        catch
        {
            selected?.Dispose();
            throw;
        }
    }

    public IReadOnlyDictionary<string, string> Defaults(bool capture)
    {
        var defaults = new Dictionary<string, string>();
        string[] roles = ["console", "multimedia", "communications"];
        for (int index = 0; index < roles.Length; index++)
        {
            int result = enumerator.GetDefaultAudioEndpoint(capture ? 1 : 0, index, out IMMDevice device);
            if (result == unchecked((int)0x80070490))
                continue;
            Native.Check(result, $"Read Windows {roles[index]} default audio endpoint");
            using var endpoint = new Endpoint(device);
            defaults.Add(roles[index], endpoint.Id);
        }
        return defaults;
    }

    public void Dispose() => Marshal.ReleaseComObject(enumerator);
}

internal sealed class Endpoint : IDisposable
{
    public string Name { get; }
    public string Id { get; }
    public IMMDevice Device { get; }

    public Endpoint(IMMDevice device)
    {
        Device = device;
        try
        {
            Native.Check(device.GetId(out string id), "Read Windows audio endpoint ID");
            Id = id;
            Native.Check(device.OpenPropertyStore(0, out IPropertyStore store), "Read Windows audio endpoint properties");
            try
            {
                var friendlyName = new PropertyKey { FormatId = new Guid("A45C254E-DF1C-4EFD-8020-67D146A850E0"), Id = 14 };
                Native.Check(store.GetValue(friendlyName, out PropertyVariant property), "Read Windows audio endpoint friendly name");
                try
                {
                    Name = Marshal.PtrToStringUni(property.StringPointer) ?? Id;
                }
                finally
                {
                    Native.PropVariantClear(ref property);
                }
            }
            finally
            {
                Marshal.ReleaseComObject(store);
            }
        }
        catch
        {
            Marshal.ReleaseComObject(device);
            throw;
        }
    }

    public void Dispose() => Marshal.ReleaseComObject(Device);

    public EndpointLevels GetLevels()
    {
        Native.Check(Device.Activate(typeof(IAudioEndpointVolume).GUID, 23, IntPtr.Zero, out object instance),
            $"Open endpoint-level information for {Name}");
        var volume = (IAudioEndpointVolume)instance;
        try
        {
            Native.Check(volume.GetMasterVolumeLevel(out float db), $"Read endpoint gain in dB for {Name}");
            Native.Check(volume.GetMasterVolumeLevelScalar(out float scalar), $"Read endpoint volume for {Name}");
            Native.Check(volume.GetMute(out int mute), $"Read endpoint mute for {Name}");
            return new EndpointLevels(mute != 0, scalar, db);
        }
        finally
        {
            Marshal.ReleaseComObject(volume);
        }
    }
}

internal readonly record struct EndpointLevels(bool Muted, float Scalar, float Decibels);

[ComVisible(true)]
[ClassInterface(ClassInterfaceType.None)]
public sealed class AudioInterfaceCompletion : IAudioInterfaceCompletion, IAudioAgileObject
{
    private readonly TaskCompletionSource<IAudioClient> result = new(TaskCreationOptions.RunContinuationsAsynchronously);

    internal Task<IAudioClient> Result => result.Task;

    public int ActivateCompleted(IAudioInterfaceOperation operation)
    {
        try
        {
            Native.Check(operation.GetActivateResult(out int activation, out object instance), "Read PICO process loopback activation result");
            Native.Check(activation, "Activate PICO process loopback audio interface");
            result.TrySetResult((IAudioClient)instance);
        }
        catch (Exception error)
        {
            result.TrySetException(error);
        }
        return 0;
    }
}

[StructLayout(LayoutKind.Sequential)]
internal struct PropertyKey
{
    public Guid FormatId;
    public uint Id;
}

[StructLayout(LayoutKind.Explicit, Size = 24)]
internal struct PropertyVariant
{
    [FieldOffset(0)] public ushort Type;
    [FieldOffset(8)] public IntPtr StringPointer;
    [FieldOffset(8)] public uint BlobLength;
    [FieldOffset(16)] public IntPtr BlobPointer;
}

[StructLayout(LayoutKind.Sequential)]
internal struct ProcessActivation
{
    public int Type;
    public uint ProcessId;
    public int Mode;
}

[StructLayout(LayoutKind.Sequential, Pack = 2)]
internal struct WaveFormat
{
    public ushort Tag;
    public ushort Channels;
    public uint Rate;
    public uint AverageBytes;
    public ushort BlockAlign;
    public ushort Bits;
    public ushort ExtraBytes;
}

[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IMMDeviceEnumerator
{
    [PreserveSig] int EnumAudioEndpoints(int flow, uint stateMask, out IMMDeviceCollection devices);
    [PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice endpoint);
}

[ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IMMDeviceCollection
{
    [PreserveSig] int GetCount(out uint count);
    [PreserveSig] int Item(uint index, out IMMDevice device);
}

[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IMMDevice
{
    [PreserveSig] int Activate(in Guid iid, uint context, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object instance);
    [PreserveSig] int OpenPropertyStore(uint mode, out IPropertyStore store);
    [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
}

[ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IPropertyStore
{
    [PreserveSig] int GetCount(out uint count);
    [PreserveSig] int GetAt(uint index, out PropertyKey key);
    [PreserveSig] int GetValue(in PropertyKey key, out PropertyVariant value);
}

[ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IAudioClient
{
    [PreserveSig] int Initialize(int shareMode, uint streamFlags, long bufferDuration, long period, IntPtr format, IntPtr sessionGuid);
    [PreserveSig] int GetBufferSize(out uint frames);
    [PreserveSig] int GetStreamLatency(out long latency);
    [PreserveSig] int GetCurrentPadding(out uint frames);
    [PreserveSig] int IsFormatSupported(int shareMode, IntPtr format, out IntPtr closestFormat);
    [PreserveSig] int GetMixFormat(out IntPtr format);
    [PreserveSig] int GetDevicePeriod(out long standardPeriod, out long minPeriod);
    [PreserveSig] int Start();
    [PreserveSig] int Stop();
    [PreserveSig] int Reset();
    [PreserveSig] int SetEventHandle(IntPtr handle);
    [PreserveSig] int GetService(in Guid interfaceId, [MarshalAs(UnmanagedType.IUnknown)] out object instance);
}

[ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IAudioCaptureClient
{
    [PreserveSig] int GetBuffer(out IntPtr buffer, out uint frames, out uint flags, out ulong devicePosition, out ulong qpc100ns);
    [PreserveSig] int ReleaseBuffer(uint frames);
    [PreserveSig] int GetNextPacketSize(out uint frames);
}

[ComImport, Guid("F294ACFC-3146-4483-A7BF-ADDCA7C260E2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IAudioRenderClient
{
    [PreserveSig] int GetBuffer(uint frames, out IntPtr data);
    [PreserveSig] int ReleaseBuffer(uint frames, uint flags);
}

[ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IAudioEndpointVolume
{
    [PreserveSig] int RegisterControlChangeNotify(IntPtr callback);
    [PreserveSig] int UnregisterControlChangeNotify(IntPtr callback);
    [PreserveSig] int GetChannelCount(out uint channels);
    [PreserveSig] int SetMasterVolumeLevel(float level, IntPtr context);
    [PreserveSig] int SetMasterVolumeLevelScalar(float level, IntPtr context);
    [PreserveSig] int GetMasterVolumeLevel(out float level);
    [PreserveSig] int GetMasterVolumeLevelScalar(out float level);
    [PreserveSig] int SetChannelVolumeLevel(uint channel, float level, IntPtr context);
    [PreserveSig] int SetChannelVolumeLevelScalar(uint channel, float level, IntPtr context);
    [PreserveSig] int GetChannelVolumeLevel(uint channel, out float level);
    [PreserveSig] int GetChannelVolumeLevelScalar(uint channel, out float level);
    [PreserveSig] int SetMute(int mute, IntPtr context);
    [PreserveSig] int GetMute(out int mute);
}

[ComVisible(true), Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioInterfaceCompletion
{
    [PreserveSig] int ActivateCompleted(IAudioInterfaceOperation operation);
}

[ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioInterfaceOperation
{
    [PreserveSig] int GetActivateResult(out int activation, [MarshalAs(UnmanagedType.IUnknown)] out object instance);
}

[ComVisible(true), Guid("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioAgileObject
{
}
