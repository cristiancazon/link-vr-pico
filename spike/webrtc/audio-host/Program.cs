using System.Diagnostics;
using System.Globalization;
using System.Text.Json;

namespace LinkVr.AudioHost;

internal static class Program
{
    private static readonly JsonSerializerOptions JsonOptions = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    [MTAThread]
    private static int Main(string[] args)
    {
        try
        {
            if (args.Length == 0 || args.Contains("--help"))
            {
                Console.WriteLine("AudioHost --pid <PICO audio process> [--mic <endpoint name substring>] [--duration 75] [--frequency 1120] [--max-lag-ms 1000] [--min-rms 0.002] [--stop-on-stdin]");
                Console.WriteLine("AudioHost --pid <PICO audio process> --output-only [--duration 75] [--frequency 1120] [--min-rms 0.002] [--stop-on-stdin]");
                Console.WriteLine("AudioHost --list | --list-outputs | --levels | --output-levels");
                Console.WriteLine("AudioHost --play <PCM16 WAV> [--speaker <output endpoint name substring>]");
                Console.WriteLine("AudioHost --clock");
                return 0;
            }

            if (args.SequenceEqual(["--clock"]))
            {
                Write(new { type = "clock", qpc100ns = Qpc100ns() });
                return 0;
            }

            using var apartment = new ComApartment();
            using var endpoints = new EndpointCollection();
            if (args is ["--levels"] or ["--output-levels"])
            {
                if (args[0] == "--levels")
                    ShowEndpointLevels(endpoints, capture: true);
                ShowEndpointLevels(endpoints, capture: false);
                return 0;
            }

            if (args.SequenceEqual(["--list"]) || args.SequenceEqual(["--list-outputs"]))
            {
                bool capture = args[0] == "--list";
                foreach (Endpoint endpoint in endpoints.Active(capture))
                {
                    using (endpoint)
                        Write(new { type = capture ? "input" : "output", endpoint.Name, endpoint.Id });
                }
                return 0;
            }

            if (args is ["--play", _] or ["--play", _, "--speaker", _])
            {
                using Endpoint speaker = endpoints.Select(capture: false, args.Length == 4 ? args[3] : null);
                WavePlayback.Play(args[1], speaker);
                return 0;
            }

            Options options = Options.Parse(args);
            using var target = Process.GetProcessById(options.ProcessId);
            using Endpoint? endpointChoice = options.OutputOnly ? null : endpoints.Select(capture: true, options.Microphone);
            var pairs = new Pairer(options.MaxLagMs);
            using AudioCapture? mic = endpointChoice is null ? null : AudioCapture.OpenMicrophone(endpointChoice, options, pairs.OnPulse);
            using AudioCapture pico = AudioCapture.OpenProcess(target.Id, options, pairs.OnPulse);
            using var cancel = new CancellationTokenSource();
            Console.CancelKeyPress += (_, eventArgs) =>
            {
                eventArgs.Cancel = true;
                cancel.Cancel();
            };

            Task<string?>? stopFromInput = options.StopOnStdin ? Task.Run(Console.ReadLine) : null;
            pico.Start();
            mic?.Start();
            Write(new
            {
                type = "ready",
                mode = options.OutputOnly ? "output-only" : "duplex",
                pid = target.Id,
                process = target.ProcessName,
                microphone = endpointChoice?.Name,
                micId = endpointChoice?.Id,
                micRate = mic?.SampleRate,
                picoRate = pico.SampleRate,
                options.Frequency,
                options.MaxLagMs,
                options.MinimumRms,
                options.DurationSeconds,
                detectorWindowMs = PulseDetector.WindowMs,
                clock = "WASAPI capture QPC in 100 ns units",
                qpc100ns = Qpc100ns(),
            });

            WaitHandle[] captureEvents = mic is null
                ? [pico.Ready, cancel.Token.WaitHandle]
                : [mic.Ready, pico.Ready, cancel.Token.WaitHandle];
            Stopwatch elapsed = Stopwatch.StartNew();
            while (!cancel.IsCancellationRequested && stopFromInput?.IsCompleted != true
                && elapsed.Elapsed.TotalSeconds < options.DurationSeconds)
            {
                WaitHandle.WaitAny(captureEvents, 25);
                mic?.Drain();
                pico.Drain();
            }

            Write(new
            {
                type = "summary",
                durationMs = elapsed.Elapsed.TotalMilliseconds,
                pairs.MicrophonePulses,
                pairs.PicoPulses,
                pairs.Matches,
                micFrames = mic?.Frames ?? 0,
                picoFrames = pico.Frames,
                micTimestampErrors = mic?.TimestampErrors ?? 0,
                picoTimestampErrors = pico.TimestampErrors,
                micDiscontinuities = mic?.Discontinuities ?? 0,
                picoDiscontinuities = pico.Discontinuities,
                micPeakRms = mic?.PeakRms ?? 0,
                picoPeakRms = pico.PeakRms,
                micPeakToneRms = mic?.PeakToneRms ?? 0,
                picoPeakToneRms = pico.PeakToneRms,
            });
            return 0;
        }
        catch (Exception error)
        {
            Write(new { type = "error", error = error.GetBaseException().Message, hresult = $"0x{error.GetBaseException().HResult:X8}" });
            return 1;
        }
    }

    internal static void Write<T>(T message)
    {
        Console.WriteLine(JsonSerializer.Serialize(message, JsonOptions));
    }

    internal static long Qpc100ns() => (long)(Stopwatch.GetTimestamp() * 10_000_000m / Stopwatch.Frequency);

    private static void ShowEndpointLevels(EndpointCollection endpoints, bool capture)
    {
        IReadOnlyDictionary<string, string> defaults = endpoints.Defaults(capture);
        foreach (Endpoint endpoint in endpoints.Active(capture))
        {
            using (endpoint)
            {
                var roles = defaults.Where(role => role.Value == endpoint.Id).Select(role => role.Key).ToArray();
                try
                {
                    EndpointLevels levels = endpoint.GetLevels();
                    Write(new { type = "endpoint-level", stream = capture ? "input" : "output", endpoint.Name, endpoint.Id,
                        defaultRoles = roles, levels.Muted, levels.Scalar, levels.Decibels });
                }
                catch (Exception error)
                {
                    Write(new { type = "endpoint-level", stream = capture ? "input" : "output", endpoint.Name, endpoint.Id,
                        defaultRoles = roles, error = error.Message });
                }
            }
        }
    }

    internal sealed record Options(
        int ProcessId, string? Microphone, double DurationSeconds, double Frequency, double MaxLagMs, double MinimumRms,
        bool StopOnStdin, bool OutputOnly)
    {
        public static Options Parse(string[] args)
        {
            Dictionary<string, string> values = new(StringComparer.Ordinal);
            string[] names = ["--pid", "--mic", "--duration", "--frequency", "--max-lag-ms", "--min-rms"];
            var flags = new HashSet<string>(StringComparer.Ordinal);
            for (int index = 0; index < args.Length;)
            {
                string name = args[index++];
                if (name is "--stop-on-stdin" or "--output-only")
                {
                    if (!flags.Add(name))
                        throw new ArgumentException($"Duplicate option: {name}.");
                    continue;
                }
                if (!names.Contains(name) || index >= args.Length || !values.TryAdd(name, args[index++]))
                    throw new ArgumentException($"Missing value, duplicate option, or unknown option: {name}.");
            }

            if (!values.TryGetValue("--pid", out string? target)
                || !int.TryParse(target, NumberStyles.None, CultureInfo.InvariantCulture, out int pid) || pid <= 0)
                throw new ArgumentException("Pass the active PICO audio process ID with --pid.");

            bool outputOnly = flags.Contains("--output-only");
            string? microphone = values.GetValueOrDefault("--mic");
            if (outputOnly && microphone is not null)
                throw new ArgumentException("--output-only cannot be combined with --mic.");

            double Number(string flag, double fallback, double min, double max)
            {
                if (!values.TryGetValue(flag, out string? value))
                    return fallback;
                if (!double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out double parsed)
                    || !double.IsFinite(parsed) || parsed < min || parsed > max)
                    throw new ArgumentException($"{flag} must be between {min} and {max}.");
                return parsed;
            }

            return new Options(pid, microphone, Number("--duration", 75, 1, 600),
                Number("--frequency", 1120, 300, 3000), Number("--max-lag-ms", 1000, 100, 5000),
                Number("--min-rms", 0.002, 0.0001, 0.5), flags.Contains("--stop-on-stdin"), outputOnly);
        }
    }

    private sealed class Pairer(double maxLagMs)
    {
        private readonly Queue<long> pendingMic = new();
        public int MicrophonePulses { get; private set; }
        public int PicoPulses { get; private set; }
        public int Matches { get; private set; }

        public void OnPulse(string stream, long onset, double rms, double toneFraction)
        {
            Write(new { type = "pulse", stream, onsetQpc100ns = onset, rms, toneFraction });
            if (stream == "mic")
            {
                MicrophonePulses++;
                pendingMic.Enqueue(onset);
                return;
            }

            PicoPulses++;
            while (pendingMic.TryPeek(out long expired) && (onset - expired) / 10000.0 > maxLagMs)
                pendingMic.Dequeue();
            if (!pendingMic.TryPeek(out long micOnset) || onset < micOnset)
                return;

            pendingMic.Dequeue();
            Matches++;
            Write(new
            {
                type = "match",
                index = Matches,
                micQpc100ns = micOnset,
                picoQpc100ns = onset,
                latencyMs = (onset - micOnset) / 10000.0,
            });
        }
    }
}
