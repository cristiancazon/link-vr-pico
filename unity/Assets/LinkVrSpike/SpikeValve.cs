#if LINKVR_WEBRTC_SPIKE
using System;
using UnityEngine;
using UnityEngine.Rendering;

namespace LinkVr.Spike
{
    public sealed class SpikeValve : MonoBehaviour
    {
        private const float ReferenceDistance = 1.5f;
        private const float RingRadius = 0.17f;
        private const float RingHalfWidth = 0.008f;
        private const int RingSegments = 96;

        private static readonly int BaseColor = Shader.PropertyToID("_BaseColor");
        private static readonly Color32 RingColor = new Color32(30, 244, 96, 255);
        private static readonly Color32 HousingColor = new Color32(45, 68, 88, 255);
        private static readonly Color32 PipeColor = new Color32(83, 106, 125, 255);
        private static readonly Color32 MetalColor = new Color32(151, 174, 191, 255);
        private static readonly Color32 HubColor = new Color32(221, 155, 73, 255);

        private Mesh ringMesh;

        public Collider Target { get; private set; }
        public Vector3 Center => transform.position;
        public Vector3 Normal => transform.forward;
        public float Radius => RingRadius;

        public static SpikeValve Create(Transform source)
        {
            var material = Resources.Load<Material>("LinkVrSpikeUnlit");
            if (material == null)
                throw new InvalidOperationException("Missing LinkVrSpikeUnlit material.");

            var valve = new GameObject("LinkVR Calibration Valve").AddComponent<SpikeValve>();
            valve.transform.SetPositionAndRotation(
                source.position + source.forward * ReferenceDistance,
                Quaternion.LookRotation(-source.forward, source.up));
            valve.Build(material);
            return valve;
        }

        public float ErrorCm(Vector3 point)
        {
            Vector3 offset = point - Center;
            float planeDistance = Vector3.Dot(offset, Normal);
            float radialError = (offset - Normal * planeDistance).magnitude - RingRadius;
            return 100f * Mathf.Sqrt(planeDistance * planeDistance + radialError * radialError);
        }

        private void Build(Material material)
        {
            const float colliderDepth = 0.02f;
            var face = gameObject.AddComponent<BoxCollider>();
            face.center = new Vector3(0f, 0f, -colliderDepth / 2f);
            face.size = new Vector3(0.42f, 0.42f, colliderDepth);
            Target = face;

            // The green ring and the front of the collider both lie at local z = 0.
            var ring = new GameObject("Calibration Ring");
            ring.transform.SetParent(transform, false);
            ringMesh = CreateRingMesh();
            ring.AddComponent<MeshFilter>().sharedMesh = ringMesh;
            SetAppearance(ring.AddComponent<MeshRenderer>(), material, RingColor);

            Quaternion pipeAxis = Quaternion.Euler(0f, 0f, 90f);
            AddPart("Pipe", PrimitiveType.Cylinder, new Vector3(0f, 0f, -0.18f),
                pipeAxis, new Vector3(0.11f, 0.38f, 0.11f), material, PipeColor);
            AddPart("Left Flange", PrimitiveType.Cylinder, new Vector3(-0.30f, 0f, -0.18f),
                pipeAxis, new Vector3(0.17f, 0.022f, 0.17f), material, MetalColor);
            AddPart("Right Flange", PrimitiveType.Cylinder, new Vector3(0.30f, 0f, -0.18f),
                pipeAxis, new Vector3(0.17f, 0.022f, 0.17f), material, MetalColor);
            AddPart("Housing", PrimitiveType.Cube, new Vector3(0f, 0f, -0.075f),
                Quaternion.identity, new Vector3(0.42f, 0.42f, 0.14f), material, HousingColor);

            AddPart("Horizontal Spoke", PrimitiveType.Cube, new Vector3(0f, 0f, -0.004f),
                Quaternion.identity, new Vector3(0.34f, 0.024f, 0.004f), material, MetalColor);
            AddPart("Vertical Spoke", PrimitiveType.Cube, new Vector3(0f, 0f, -0.004f),
                Quaternion.identity, new Vector3(0.024f, 0.34f, 0.004f), material, MetalColor);
            AddPart("Stem", PrimitiveType.Cylinder, new Vector3(0f, 0f, -0.006f),
                Quaternion.Euler(90f, 0f, 0f), new Vector3(0.075f, 0.005f, 0.075f), material, HubColor);
        }

        private static Mesh CreateRingMesh()
        {
            var vertices = new Vector3[RingSegments * 2];
            var triangles = new int[RingSegments * 6];

            for (int segment = 0; segment < RingSegments; segment++)
            {
                float angle = segment * (2f * Mathf.PI / RingSegments);
                var direction = new Vector3(Mathf.Cos(angle), Mathf.Sin(angle), 0f);
                int vertex = segment * 2;
                int nextVertex = (vertex + 2) % vertices.Length;
                vertices[vertex] = direction * (RingRadius - RingHalfWidth);
                vertices[vertex + 1] = direction * (RingRadius + RingHalfWidth);

                int triangle = segment * 6;
                triangles[triangle] = vertex;
                triangles[triangle + 1] = vertex + 1;
                triangles[triangle + 2] = nextVertex;
                triangles[triangle + 3] = nextVertex;
                triangles[triangle + 4] = vertex + 1;
                triangles[triangle + 5] = nextVertex + 1;
            }

            var mesh = new Mesh { name = "LinkVR Calibration Ring" };
            mesh.vertices = vertices;
            mesh.triangles = triangles;
            mesh.RecalculateNormals();
            mesh.RecalculateBounds();
            return mesh;
        }

        private void AddPart(string partName, PrimitiveType shape, Vector3 position,
            Quaternion rotation, Vector3 scale, Material material, Color32 color)
        {
            GameObject part = GameObject.CreatePrimitive(shape);
            part.name = partName;
            part.transform.SetParent(transform, false);
            part.transform.SetLocalPositionAndRotation(position, rotation);
            part.transform.localScale = scale;
            SetAppearance(part.GetComponent<MeshRenderer>(), material, color);

            Collider collider = shape == PrimitiveType.Cylinder
                ? part.GetComponent<CapsuleCollider>()
                : part.GetComponent<BoxCollider>();
            collider.enabled = false;
            Destroy(collider);
        }

        private static void SetAppearance(MeshRenderer renderer, Material material, Color32 color)
        {
            renderer.sharedMaterial = material;
            renderer.shadowCastingMode = ShadowCastingMode.Off;
            renderer.receiveShadows = false;
            var properties = new MaterialPropertyBlock();
            properties.SetColor(BaseColor, color);
            renderer.SetPropertyBlock(properties);
        }

        private void OnDestroy()
        {
            if (ringMesh != null)
                Destroy(ringMesh);
        }
    }
}
#endif
