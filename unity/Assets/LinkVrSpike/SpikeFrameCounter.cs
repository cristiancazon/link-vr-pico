#if LINKVR_WEBRTC_SPIKE
using System;
using UnityEngine;
using UnityEngine.Rendering;

namespace LinkVr.Spike
{
    internal sealed class SpikeFrameCounter : IDisposable
    {
        private const int DigitSize = 24;
        private const int DigitCount = 5;
        private const int Width = DigitSize * DigitCount;
        private const int Left = 700;
        private const int Top = 8;

        // Segments: top, upper right, lower right, bottom, lower left, upper left, middle.
        private static readonly byte[] Digits = { 0x3f, 0x06, 0x5b, 0x4f, 0x66, 0x6d, 0x7d, 0x07, 0x7f, 0x6f };
        private static readonly RectInt[] Segments =
        {
            new RectInt(7, 2, 10, 4), new RectInt(17, 5, 4, 6), new RectInt(17, 13, 4, 6),
            new RectInt(7, 18, 10, 4), new RectInt(3, 13, 4, 6), new RectInt(3, 5, 4, 6),
            new RectInt(7, 10, 10, 4)
        };

        private readonly Color32[] pixels = new Color32[Width * DigitSize];
        private readonly Texture2D texture;
        private readonly Material material;
        private readonly Mesh mesh;
        private readonly MeshRenderer renderer;
        private ushort frameId;

        public SpikeFrameCounter(Camera camera, Material source)
        {
            texture = new Texture2D(Width, DigitSize, TextureFormat.RGBA32, false)
            {
                name = "LinkVR Decimal Frame Counter",
                filterMode = FilterMode.Point,
                wrapMode = TextureWrapMode.Clamp
            };
            material = new Material(source);
            material.SetTexture("_BaseMap", texture);
            float depth = camera.nearClipPlane + 0.04f;
            Vector3 Vertex(int x, int y) => camera.transform.InverseTransformPoint(
                camera.ViewportToWorldPoint(new Vector3(x / 960f, 1f - y / 540f, depth)));

            mesh = new Mesh
            {
                name = "LinkVR Decimal Frame Counter",
                vertices = new[] { Vertex(Left, Top + DigitSize), Vertex(Left, Top),
                    Vertex(Left + Width, Top), Vertex(Left + Width, Top + DigitSize) },
                uv = new[] { Vector2.zero, Vector2.up, Vector2.one, Vector2.right },
                triangles = new[] { 0, 1, 2, 0, 2, 3 }
            };
            mesh.RecalculateBounds();

            var counter = new GameObject("LinkVR Decimal Frame Counter");
            counter.transform.SetParent(camera.transform, false);
            counter.layer = camera.gameObject.layer;
            counter.AddComponent<MeshFilter>().sharedMesh = mesh;
            renderer = counter.AddComponent<MeshRenderer>();
            renderer.sharedMaterial = material;
            renderer.shadowCastingMode = ShadowCastingMode.Off;
            renderer.receiveShadows = false;
            renderer.forceRenderingOff = true;
        }

        public void Begin(ushort id)
        {
            frameId = id;
            Array.Fill(pixels, new Color32(0, 0, 0, 255));
            int number = id;
            var white = new Color32(255, 255, 255, 255);
            for (int digit = DigitCount - 1; digit >= 0; digit--)
            {
                int mask = Digits[number % 10];
                number /= 10;
                for (int segment = 0; segment < Segments.Length; segment++)
                {
                    if ((mask & (1 << segment)) == 0)
                        continue;

                    RectInt rect = Segments[segment];
                    for (int y = rect.yMin; y < rect.yMax; y++)
                    for (int x = rect.xMin; x < rect.xMax; x++)
                        pixels[(DigitSize - 1 - y) * Width + digit * DigitSize + x] = white;
                }
            }

            texture.SetPixels32(pixels);
            texture.Apply(false, false);
            renderer.forceRenderingOff = false;
        }

        public void End()
        {
            renderer.forceRenderingOff = true;
            if (frameId % 64 == 0)
            {
                int firstFrame = (frameId + 65536 - 63) % 65536;
                Debug.Log($"[LinkVR Spike] Rendered frame IDs {firstFrame}..{frameId}.");
            }
        }

        public void Dispose()
        {
            UnityEngine.Object.Destroy(renderer.gameObject);
            UnityEngine.Object.Destroy(mesh);
            UnityEngine.Object.Destroy(material);
            UnityEngine.Object.Destroy(texture);
        }
    }
}
#endif
