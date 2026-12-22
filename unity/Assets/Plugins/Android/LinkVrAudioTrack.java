package com.linkvr.spike;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.os.Build;
import android.os.Process;

public final class LinkVrAudioTrack {
    private static final int CHANNELS = 2;
    private final AudioTrack track;
    private final int burstFrames;
    private final int targetFrames;
    private final int prefillFrames;
    private long writtenFrames;
    private boolean playing;

    public LinkVrAudioTrack(Context context) {
        AudioManager manager = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        int sampleRate = readProperty(manager, AudioManager.PROPERTY_OUTPUT_SAMPLE_RATE, 48000);
        burstFrames = readProperty(manager, AudioManager.PROPERTY_OUTPUT_FRAMES_PER_BUFFER, 192);
        targetFrames = Math.multiplyExact(2, burstFrames);
        int frameBytes = CHANNELS * Short.BYTES;
        int minimumBytes = AudioTrack.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_OUT_STEREO,
                AudioFormat.ENCODING_PCM_16BIT);
        int capacityBytes = Math.max(minimumBytes, Math.multiplyExact(targetFrames, frameBytes));
        AudioAttributes.Builder attributes = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH);
        if (Build.VERSION.SDK_INT >= 32) {
            attributes.setSpatializationBehavior(AudioAttributes.SPATIALIZATION_BEHAVIOR_NEVER);
        }
        AudioFormat format = new AudioFormat.Builder()
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(sampleRate)
                .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO)
                .build();

        AudioTrack output = new AudioTrack.Builder()
                .setAudioAttributes(attributes.build())
                .setAudioFormat(format)
                .setTransferMode(AudioTrack.MODE_STREAM)
                .setBufferSizeInBytes(capacityBytes)
                .setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
                .build();
        try {
            if (output.getState() != AudioTrack.STATE_INITIALIZED) {
                throw new IllegalStateException("AudioTrack initialization failed");
            }
            output.setBufferSizeInFrames(Math.min(targetFrames, output.getBufferCapacityInFrames()));
            if (output.getBufferSizeInFrames() < burstFrames) {
                throw new IllegalStateException("AudioTrack cannot buffer one native output burst");
            }
            prefillFrames = Build.VERSION.SDK_INT >= 31 ? output.setStartThresholdInFrames(burstFrames) : burstFrames;
            track = output;
        } catch (RuntimeException error) {
            output.release();
            throw error;
        }
    }

    private static int readProperty(AudioManager manager, String property, int fallback) {
        try {
            int value = manager == null ? 0 : Integer.parseInt(manager.getProperty(property));
            return value > 0 ? value : fallback;
        } catch (NumberFormatException ignored) {
            return fallback;
        }
    }

    public void setWriterPriority() {
        try {
            Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO);
        } catch (SecurityException ignored) {
            // The writer remains dedicated even if Android declines the audio priority.
        }
    }

    public int getSampleRate() {
        return track.getSampleRate();
    }

    public int write(short[] pcm, int frames) {
        int result = track.write(pcm, 0, frames * CHANNELS, AudioTrack.WRITE_NON_BLOCKING);
        if (result < 0) {
            return result;
        }
        int written = result / CHANNELS;
        writtenFrames += written;
        if (!playing && writtenFrames >= prefillFrames) {
            track.play();
            playing = true;
        }
        return written;
    }

    public String getStats() {
        int threshold = Build.VERSION.SDK_INT >= 31 ? track.getStartThresholdInFrames() : -1;
        AudioDeviceInfo routed = track.getRoutedDevice();
        long head = Integer.toUnsignedLong(track.getPlaybackHeadPosition());
        long pending = (writtenFrames - head) & 0xffffffffL;
        return "Android AudioTrack session=" + track.getAudioSessionId()
                + ", outputSampleRate=" + track.getSampleRate() + ", channels=" + CHANNELS
                + ", performanceMode=" + track.getPerformanceMode()
                + ", routeType=" + (routed != null ? routed.getType() : -1)
                + ", burstFrames=" + burstFrames + ", targetFrames=" + targetFrames
                + ", bufferFrames=" + track.getBufferSizeInFrames()
                + ", capacityFrames=" + track.getBufferCapacityInFrames()
                + ", prefillFrames=" + prefillFrames + ", startThresholdFrames=" + threshold
                + ", pendingFrames=" + pending + ", underruns=" + track.getUnderrunCount();
    }

    public void close() {
        try {
            if (playing) {
                track.pause();
                track.flush();
            }
        } finally {
            track.release();
        }
    }
}
