using System;
using System.IO;
using System.Linq;
using UnityEditor;
using UnityEditor.Build;
using UnityEditor.Build.Reporting;
using UnityEngine;

namespace LinkVr.Editor
{
    internal static class LinkVrLocalSetupBuild
    {
        public static void BuildAndroid()
        {
            BuildAndroid("LocalSetup", "VRLinkPico-Setup.apk", BuildOptions.None, Array.Empty<string>());
        }

        public static void BuildWebRtcSpikeAndroid()
        {
            var android = NamedBuildTarget.Android;
            var packageName = PlayerSettings.GetApplicationIdentifier(android);
            var productName = PlayerSettings.productName;
            var httpOption = PlayerSettings.insecureHttpOption;
            var internet = PlayerSettings.Android.forceInternetPermission;

            try
            {
                PlayerSettings.SetApplicationIdentifier(android, packageName + ".spike");
                PlayerSettings.productName = "VR Link PICO WebRTC";
                PlayerSettings.insecureHttpOption = InsecureHttpOption.DevelopmentOnly;
                PlayerSettings.Android.forceInternetPermission = true;
                BuildAndroid("WebRtcSpike", "VRLinkPico-WebRtcSpike.apk", BuildOptions.Development,
                    new[] { "LINKVR_WEBRTC_SPIKE" });
            }
            finally
            {
                PlayerSettings.SetApplicationIdentifier(android, packageName);
                PlayerSettings.productName = productName;
                PlayerSettings.insecureHttpOption = httpOption;
                PlayerSettings.Android.forceInternetPermission = internet;
            }
        }

        private static void BuildAndroid(string directory, string fileName, BuildOptions options, string[] defines)
        {
            var scenes = EditorBuildSettings.scenes
                .Where(scene => scene.enabled)
                .Select(scene => scene.path)
                .ToArray();
            if (scenes.Length == 0)
                throw new BuildFailedException("The project has no enabled scenes.");

            var outputDirectory = Path.GetFullPath(Path.Combine("Builds", directory));
            var outputPath = Path.Combine(outputDirectory, fileName);
            var arguments = Environment.GetCommandLineArgs();
            int outputArgument = Array.IndexOf(arguments, "-buildOutput");
            if (outputArgument >= 0 && outputArgument + 1 < arguments.Length)
                outputPath = Path.GetFullPath(arguments[outputArgument + 1]);

            Directory.CreateDirectory(Path.GetDirectoryName(outputPath));
            var report = BuildPipeline.BuildPlayer(new BuildPlayerOptions
            {
                scenes = scenes,
                target = BuildTarget.Android,
                locationPathName = outputPath,
                options = options,
                extraScriptingDefines = defines
            });

            if (report.summary.result != BuildResult.Succeeded)
                throw new BuildFailedException($"Android build ended with {report.summary.result}.");
        }
    }
}
