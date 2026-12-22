namespace LinkVr.AudioHost;

internal sealed class PulseDetector(
    string stream, uint sampleRate, double frequency, double minimumRms, Action<string, long, double, double> onPulse)
{
    public const int WindowMs = 20;
    private const double MinimumToneFraction = 0.28;
    private const int PositiveWindows = 3;
    private const int QuietWindows = 2;

    private readonly int windowSize = checked((int)(sampleRate * WindowMs / 1000));
    private readonly double[] frequencyCoefficients = [Coefficient(frequency - 42, sampleRate),
        Coefficient(frequency, sampleRate), Coefficient(frequency + 42, sampleRate)];
    private readonly double[] previous = new double[3];
    private readonly double[] prior = new double[3];
    private int samples;
    private int positive;
    private int quiet;
    private double sumSquares;
    private long windowStart;
    private long onset;
    private bool active;

    public double PeakRms { get; private set; }
    public double PeakToneRms { get; private set; }

    private static double Coefficient(double hz, uint rate) => 2 * Math.Cos(2 * Math.PI * hz / rate);

    public void Add(double sample, long qpc)
    {
        if (samples == 0)
            windowStart = qpc;
        sumSquares += sample * sample;
        for (int bin = 0; bin < frequencyCoefficients.Length; bin++)
        {
            double current = sample + frequencyCoefficients[bin] * previous[bin] - prior[bin];
            prior[bin] = previous[bin];
            previous[bin] = current;
        }

        if (++samples < windowSize)
            return;

        double peak = 0;
        for (int bin = 0; bin < frequencyCoefficients.Length; bin++)
        {
            double power = previous[bin] * previous[bin] + prior[bin] * prior[bin] - frequencyCoefficients[bin] * previous[bin] * prior[bin];
            peak = Math.Max(peak, power);
        }

        double rms = Math.Sqrt(sumSquares / samples);
        double toneFraction = sumSquares > 0 ? Math.Clamp(2 * peak / (samples * sumSquares), 0, 1) : 0;
        ObserveWindow(rms, toneFraction);
        ResetWindow();
    }

    private void ObserveWindow(double rms, double toneFraction)
    {
        PeakRms = Math.Max(PeakRms, rms);
        if (toneFraction >= MinimumToneFraction)
            PeakToneRms = Math.Max(PeakToneRms, rms);
        if (rms >= minimumRms && toneFraction >= MinimumToneFraction)
        {
            quiet = 0;
            if (positive++ == 0)
                onset = windowStart;
            if (!active && positive >= PositiveWindows)
            {
                active = true;
                onPulse(stream, onset, rms, toneFraction);
            }
            return;
        }

        positive = 0;
        if (++quiet >= QuietWindows)
            active = false;
    }

    public void Reset()
    {
        active = false;
        positive = 0;
        quiet = 0;
        ResetWindow();
    }

    private void ResetWindow()
    {
        samples = 0;
        sumSquares = 0;
        Array.Clear(previous);
        Array.Clear(prior);
    }
}
