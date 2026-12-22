#if LINKVR_WEBRTC_SPIKE
using System;
using System.Collections.Generic;
using UnityEngine;
using UnityEngine.Rendering;

namespace LinkVr.Spike
{
    internal sealed class SpikeAnchor : IDisposable
    {
        private const int MarkerCells = 28;
        private const int PoseCapacity = 1024;
        private const int MaxPoints = 64;
        private const int MaxGesturePoints = 256;
        private const int MaxBatchPoints = 16;
        private const double GestureLifetimeSeconds = 10.0;
        private const double PoseLifetimeSeconds = 6.0;
        private const double StateIntervalSeconds = 0.4;
        private const float StrokeOffsetM = 0.008f;
        private const float ScreenDepthM = 2f;

        private readonly FramePose[] poses = new FramePose[PoseCapacity];
        private readonly Color32[] pixels = new Color32[MarkerCells];
        private Camera camera;
        private SpikeValve valve;
        private MeshRenderer barcode;
        private Mesh barcodeMesh;
        private Texture2D barcodeTexture;
        private Material barcodeMaterial;
        private Material strokeMaterial;
        private Material screenMaterial;
        private Mesh previewDotMesh;
        private SpikeFrameCounter frameCounter;
        private bool latencyDiagnostics;
        private readonly List<CommittedStroke> strokes = new List<CommittedStroke>();
        private Gesture activeGesture;
        private int lastGestureId;
        private string lastGestureMode;
        private string lastGestureError;
        private readonly Queue<GestureReply> gestureReplies = new Queue<GestureReply>();
        private readonly List<RenderSample> pendingRender = new List<RenderSample>();
        private readonly Queue<RenderSample> rendered = new Queue<RenderSample>();
        private FramePose latestPose;
        private int nextStrokeId;
        private ushort nextId;
        private double nextAnchorStateAt;
        private double nextScreenStateAt;

        private sealed class CommittedStroke
        {
            public int id;
            public bool anchored;
            public GameObject root;
            public FramePose origin;
            public Vector3[] points;
            public ImagePoint[] screenInput;
            public LineRenderer[] lines;
            public int[] segmentPointCounts;
            public bool clipped;
        }

        private sealed class StrokePath
        {
            public readonly List<List<Vector3>> segments = new List<List<Vector3>>();
            public List<Vector3> current;
            public bool hasPrevious;
            public bool previousHit;
            public Vector2 previousUv;
            public Vector3 previousPoint;
            public bool clipped;

            public void Add(Vector3 point)
            {
                if (current == null)
                {
                    current = new List<Vector3>();
                    segments.Add(current);
                }

                current.Add(point);
            }

            public void CloseSegment()
            {
                if (current != null && current.Count < 2)
                    segments.RemoveAt(segments.Count - 1);

                current = null;
            }
        }

        private sealed class Gesture
        {
            public int id;
            public string mode;
            public bool anchored;
            public FramePose pose;
            public double deadline;
            public int lastBatch;
            public readonly List<ImagePoint> input = new List<ImagePoint>();
            public readonly StrokePath path = new StrokePath();
            public readonly List<LineRenderer> lines = new List<LineRenderer>();
            public GameObject root;
            public GameObject dot;
        }

        private sealed class RenderSample
        {
            public Gesture gesture;
            public int batch;
            public double receivedMs;
            public double renderedMs;
            public int frameId;
            public Vector3 witness;
        }

        [Serializable]
        private sealed class ImagePoint
        {
            public float u = -1f;
            public float v = -1f;

            public bool IsInFrame => u >= 0f && u <= 1f && v >= 0f && v <= 1f;
            public Vector2 UV => new Vector2(u, v);
        }

        [Serializable]
        private sealed class AnnotationRequest
        {
            public string type;
            public string mode;
            public int strokeId;
            public int batch;
            public int frameId;
            public ImagePoint point;
            public ImagePoint[] points;
        }

        [Serializable]
        private sealed class GestureReply
        {
            public string type;
            public int strokeId;
            public int frameId;
            public int strokeCount;
            public bool accepted;
            public string error;
        }

        [Serializable]
        private sealed class DrawingRender
        {
            public string type = "drawing-render";
            public int strokeId;
            public string phase;
            public int batch;
            public int frameId;
            public string mode;
            public double renderedMs;
            public double renderElapsedMs;
        }

        [Serializable]
        private sealed class AnchorResult
        {
            public string type = "anchor-result";
            public bool accepted;
            public string error;
            public int strokeCount;
            public int strokeId;
            public int gestureId;
            public int frameId;
            public int points;
            public float maxErrorCm;
            public float distanceM;
            public ImagePoint valveCenter;
            public Vector3[] worldPoints;
            public int[] segmentPointCounts;
            public bool clipped;
        }

        [Serializable]
        private sealed class AnchorState
        {
            public string type = "anchor-state";
            public int strokeCount;
            public int strokeId;
            public int frameId;
            public int anchorFrameId;
            public Vector3 originalPosition;
            public Quaternion originalRotation;
            public Vector3 capturePosition;
            public Quaternion captureRotation;
            public float positionOffsetM;
            public float rotationOffsetDeg;
            public float distanceM;
            public float maxErrorCm;
            public float worldDriftCm;
            public bool valveVisible;
            public ImagePoint valveCenter;
            public ImagePoint[] valveRing;
            public ImagePoint[] projectedStroke;
            public Vector3[] worldPoints;
            public int[] segmentPointCounts;
            public bool clipped;
        }

        [Serializable]
        private sealed class ScreenReport
        {
            public string type;
            public bool accepted;
            public string error;
            public int strokeCount;
            public int strokeId;
            public int gestureId;
            public int frameId;
            public int points;
            public Vector3 capturePosition;
            public Quaternion captureRotation;
            public float positionOffsetM;
            public float rotationOffsetDeg;
            public float maxScreenDriftUv;
            public Vector3[] localPoints;
            public Vector3[] worldPoints;
            public ImagePoint[] projectedStroke;
        }

        [Serializable]
        private sealed class AnnotationCommand
        {
            public string type = "annotation-command";
            public string action;
            public bool accepted;
            public string error;
            public int strokeCount;
        }

        private struct FramePose
        {
            public bool valid;
            public ushort id;
            public double capturedAt;
            public Vector3 position;
            public Quaternion rotation;
            public Matrix4x4 worldToClip;
            public Matrix4x4 clipToWorld;
            public Matrix4x4 localToWorld;

            public Ray RayThrough(Vector2 point)
            {
                var clip = new Vector4(point.x * 2f - 1f, 1f - point.y * 2f, 0f, 1f);
                var world = clipToWorld * clip;
                return new Ray(position, (new Vector3(world.x, world.y, world.z) / world.w - position).normalized);
            }

            public ImagePoint Project(Vector3 world)
            {
                var clip = worldToClip * new Vector4(world.x, world.y, world.z, 1f);
                if (clip.w <= 0f)
                    return null;

                return new ImagePoint { u = (clip.x / clip.w + 1f) * 0.5f, v = (1f - clip.y / clip.w) * 0.5f };
            }
        }

        public void Initialize(Camera captureCamera, Transform source, Material sharedMaterial, bool frameDiagnostics = false,
            bool latencyDiagnostics = false)
        {
            camera = captureCamera;
            this.latencyDiagnostics = latencyDiagnostics;
            valve = SpikeValve.Create(source);
            Physics.SyncTransforms();
            strokeMaterial = new Material(sharedMaterial);
            strokeMaterial.SetColor("_BaseColor", new Color(1f, 0.31f, 0.025f, 1f));
            screenMaterial = Resources.Load<Material>("LinkVrSpikeScreenOverlay");

            barcodeTexture = new Texture2D(MarkerCells, 1, TextureFormat.RGBA32, false)
            {
                name = "LinkVR Frame Marker Pixels",
                filterMode = FilterMode.Point,
                wrapMode = TextureWrapMode.Clamp
            };
            barcodeMaterial = new Material(sharedMaterial);
            barcodeMaterial.SetTexture("_BaseMap", barcodeTexture);
            var band = new GameObject("LinkVR Frame Marker");
            band.transform.SetParent(camera.transform, false);
            band.layer = camera.gameObject.layer;
            barcode = band.AddComponent<MeshRenderer>();
            barcode.forceRenderingOff = true;
            barcode.sharedMaterial = barcodeMaterial;
            barcode.shadowCastingMode = ShadowCastingMode.Off;
            barcode.receiveShadows = false;
            barcodeMesh = new Mesh { name = "LinkVR Frame Marker Mesh" };
            SetBarcodeVertices();
            barcodeMesh.uv = new[] { Vector2.zero, Vector2.up, Vector2.one, Vector2.right };
            barcodeMesh.triangles = new[] { 0, 1, 2, 0, 2, 3 };
            band.AddComponent<MeshFilter>().sharedMesh = barcodeMesh;
            if (frameDiagnostics)
                frameCounter = new SpikeFrameCounter(camera, sharedMaterial);

            RenderPipelineManager.beginCameraRendering += BeginCapture;
            RenderPipelineManager.endCameraRendering += EndCapture;
        }

        private void SetBarcodeVertices()
        {
            float depth = camera.nearClipPlane + 0.04f;
            // Sample centers are x = 24 + index * 24 and y = 20 on a 960 x 540 top-origin image.
            const float left = 12f;
            const float right = left + MarkerCells * 24f;
            const float top = 8f;
            const float bottom = 32f;
            barcodeMesh.vertices = new[]
            {
                BarcodeVertex(left, bottom, depth), BarcodeVertex(left, top, depth),
                BarcodeVertex(right, top, depth), BarcodeVertex(right, bottom, depth)
            };
            barcodeMesh.RecalculateBounds();
        }

        private Vector3 BarcodeVertex(float x, float y, float depth)
        {
            var viewport = new Vector3(x / 960f, 1f - y / 540f, depth);
            return camera.transform.InverseTransformPoint(camera.ViewportToWorldPoint(viewport));
        }

        private void BeginCapture(ScriptableRenderContext context, Camera renderingCamera)
        {
            if (renderingCamera != camera)
                return;

            ExpireGesture();
            unchecked { ++nextId; }
            var viewProjection = camera.projectionMatrix * camera.worldToCameraMatrix;
            latestPose = new FramePose
            {
                valid = true,
                id = nextId,
                capturedAt = Time.realtimeSinceStartupAsDouble,
                position = camera.transform.position,
                rotation = camera.transform.rotation,
                worldToClip = viewProjection,
                clipToWorld = viewProjection.inverse,
                localToWorld = camera.transform.localToWorldMatrix
            };
            poses[nextId % PoseCapacity] = latestPose;

            const uint sync = 0b1010;
            uint checksum = (uint)((nextId >> 8) ^ (nextId & 0xFF) ^ 0xA5);
            uint marker = (sync << 24) | ((uint)nextId << 8) | checksum;
            for (int index = 0; index < pixels.Length; index++)
            {
                byte level = ((marker >> (pixels.Length - 1 - index)) & 1) != 0 ? (byte)255 : (byte)0;
                pixels[index] = new Color32(level, level, level, 255);
            }

            barcodeTexture.SetPixels32(pixels);
            barcodeTexture.Apply(false, false);
            barcode.forceRenderingOff = false;
            frameCounter?.Begin(nextId);
        }

        private void EndCapture(ScriptableRenderContext context, Camera renderingCamera)
        {
            if (renderingCamera != camera)
                return;

            barcode.forceRenderingOff = true;
            frameCounter?.End();
            if (pendingRender.Count == 0)
                return;

            double renderedMs = Time.realtimeSinceStartupAsDouble * 1000.0;
            foreach (var sample in pendingRender)
            {
                if (sample.gesture.root == null || !sample.gesture.root.activeInHierarchy || !HasRenderedGeometry(sample))
                    continue;

                Vector3 world = sample.gesture.anchored ? sample.witness :
                    latestPose.localToWorld.MultiplyPoint3x4(sample.witness);
                if (latestPose.Project(world) is not { IsInFrame: true })
                    continue;

                sample.frameId = latestPose.id;
                sample.renderedMs = renderedMs;
                if (rendered.Count == MaxGesturePoints)
                    rendered.Dequeue();

                rendered.Enqueue(sample);
            }

            pendingRender.Clear();
        }

        private bool HasRenderedGeometry(RenderSample sample)
        {
            Gesture gesture = sample.gesture;
            Vector3 offset = gesture.anchored ? valve.Normal * StrokeOffsetM : Vector3.zero;
            foreach (var segment in gesture.path.segments)
            {
                if (segment.Count == 1 && gesture.dot != null && gesture.dot.activeInHierarchy &&
                    segment[0] + offset == sample.witness)
                    return true;

                for (int index = 1; index < segment.Count; index++)
                {
                    Vector3 first = segment[index - 1];
                    Vector3 second = segment[index];
                    if (first != second && (first + offset == sample.witness || second + offset == sample.witness))
                        return true;
                }
            }

            return false;
        }

        public string Receive(string json)
        {
            double receivedMs = Time.realtimeSinceStartupAsDouble * 1000.0;
            var request = new AnnotationRequest { frameId = -1, batch = -1 };
            try
            {
                JsonUtility.FromJsonOverwrite(json, request);
            }
            catch (ArgumentException)
            {
                return null;
            }

            ExpireGesture();
            return request.type switch
            {
                "anchor" => ReceiveAnchor(request),
                "screen" => ReceiveScreen(request),
                "begin" => BeginGesture(request, receivedMs),
                "points" => AppendGesture(request, receivedMs),
                "end" => FinishGesture(request),
                "cancel" => CancelGesture(request),
                "undo" => ApplyAnnotationCommand(request.type),
                "clear" => ApplyAnnotationCommand(request.type),
                _ => null
            };
        }

        private string ReceiveAnchor(AnnotationRequest request)
        {
            if (activeGesture != null)
                return RejectAnchor(request.frameId, "stroke_in_progress");

            string error = GetFramePose(request.frameId, out FramePose pose);
            if (error != null)
                return RejectAnchor(request.frameId, error);

            error = CheckPoints(request.points);
            if (error != null)
                return RejectAnchor(request.frameId, error);

            var segments = ClipStroke(pose, request.points, out bool clipped);
            if (segments.Count == 0)
                return RejectAnchor(request.frameId, "missed_valve");

            Vector3 depthOffset = valve.Normal * StrokeOffsetM;
            float maxErrorCm = 0f;
            foreach (var points in segments)
            {
                for (int vertex = 0; vertex < points.Length; vertex++)
                {
                    maxErrorCm = Mathf.Max(maxErrorCm, valve.ErrorCm(points[vertex]));
                    points[vertex] += depthOffset;
                }
            }

            var stroke = CommitStroke(segments, pose, anchored: true, clipped: clipped);
            return BuildAnchorResult(stroke, maxErrorCm);
        }

        private string BuildAnchorResult(CommittedStroke stroke, float maxErrorCm, int gestureId = 0)
        {
            FramePose pose = stroke.origin;
            var result = new AnchorResult
            {
                frameId = pose.id,
                accepted = true,
                strokeCount = strokes.Count,
                strokeId = stroke.id,
                gestureId = gestureId,
                points = stroke.points.Length,
                maxErrorCm = maxErrorCm,
                distanceM = Vector3.Distance(pose.position, valve.Center),
                valveCenter = pose.Project(valve.Center),
                worldPoints = stroke.points,
                segmentPointCounts = stroke.segmentPointCounts,
                clipped = stroke.clipped
            };
            Debug.Log($"[LinkVR Spike] Anchored {result.points} points from frame {pose.id} " +
                $"at {result.distanceM:F3} m. Maximum error: {result.maxErrorCm:F2} cm. " +
                $"Segments: {stroke.segmentPointCounts.Length}, clipped: {stroke.clipped}.");
            return JsonUtility.ToJson(result);
        }

        private string RejectAnchor(int frameId, string error, int gestureId = 0)
        {
            Debug.Log($"[LinkVR Spike] Rejected anchor frame {frameId}: {error}.");
            return JsonUtility.ToJson(new AnchorResult
                { frameId = frameId, error = error, strokeCount = strokes.Count, gestureId = gestureId });
        }

        private string ReceiveScreen(AnnotationRequest request)
        {
            if (activeGesture != null)
                return RejectScreen("stroke_in_progress");

            string error = CheckPoints(request.points);
            if (error == null)
                error = CheckScreen();

            if (error != null)
                return RejectScreen(error);

            var positions = new Vector3[request.points.Length];
            for (int i = 0; i < positions.Length; i++)
            {
                positions[i] = ScreenPosition(request.points[i]);
            }

            var stroke = CommitStroke(new[] { positions }, latestPose, anchored: false, screenInput: request.points);
            Debug.Log($"[LinkVR Spike] Screen stroke {stroke.id} with {stroke.points.Length} points at depth {ScreenDepthM:F1} m.");
            return BuildScreenReport(stroke, "screen-result");
        }

        private string CheckScreen()
        {
            return !latestPose.valid || screenMaterial == null || screenMaterial.shader == null ||
                !screenMaterial.shader.isSupported ? "screen_unavailable" : null;
        }

        private string RejectScreen(string error, int gestureId = 0) => JsonUtility.ToJson(new ScreenReport
            { type = "screen-result", error = error, strokeCount = strokes.Count, gestureId = gestureId });

        private Vector3 ScreenPosition(ImagePoint point)
        {
            var viewport = new Vector3(point.u, 1f - point.v, ScreenDepthM);
            Vector3 local = camera.transform.InverseTransformPoint(camera.ViewportToWorldPoint(viewport));
            local.z = ScreenDepthM;
            return local;
        }

        private string GetFramePose(int frameId, out FramePose pose)
        {
            pose = default;
            if (frameId < 0 || frameId > ushort.MaxValue)
                return "invalid_frame";

            pose = poses[frameId % PoseCapacity];
            return !pose.valid || pose.id != frameId ||
                Time.realtimeSinceStartupAsDouble - pose.capturedAt > PoseLifetimeSeconds ? "frame_expired" : null;
        }

        private static string CheckPoints(ImagePoint[] points)
        {
            if (points == null || points.Length < 2 || points.Length > MaxPoints)
                return "point_count";

            foreach (var point in points)
            {
                if (!IsDrawable(point))
                    return "outside_video";
            }

            return null;
        }

        private static bool IsDrawable(ImagePoint point) => point != null && point.IsInFrame && point.v >= 32f / 540f;

        private string BeginGesture(AnnotationRequest request, double receivedMs)
        {
            bool anchored = request.mode == "anchor";
            FramePose pose = latestPose;
            string error = null;
            if (request.strokeId <= lastGestureId)
                error = "invalid_stroke";
            else if (activeGesture != null)
                error = "stroke_in_progress";
            else if (!anchored && request.mode != "screen")
                error = "invalid_mode";
            else if (!IsDrawable(request.point))
                error = "outside_video";
            else
                error = anchored ? GetFramePose(request.frameId, out pose) : CheckScreen();

            if (error != null)
                return FormatGestureReply("beginAck", request.strokeId, request.frameId, error);

            var gesture = new Gesture
            {
                id = request.strokeId,
                mode = request.mode,
                anchored = anchored,
                pose = pose,
                deadline = receivedMs / 1000.0 + GestureLifetimeSeconds,
                root = CreateStrokeRoot(anchored)
            };
            activeGesture = gesture;
            lastGestureId = gesture.id;
            lastGestureMode = gesture.mode;
            lastGestureError = null;
            AddGesturePoint(gesture, request.point);
            RefreshPreview(gesture, 0, receivedMs);
            return FormatGestureReply("beginAck", gesture.id, pose.id);
        }

        private string AppendGesture(AnnotationRequest request, double receivedMs)
        {
            Gesture gesture = activeGesture;
            if (gesture == null || request.strokeId != gesture.id)
                return FormatGestureReply("drawing-error", request.strokeId, -1, GestureError(request.strokeId));

            int batch = request.batch == -1 ? gesture.lastBatch + 1 : request.batch;
            if (batch != gesture.lastBatch + 1)
                return FormatGestureReply("drawing-error", gesture.id, gesture.pose.id, "invalid_batch");

            if (request.points == null || request.points.Length == 0 || request.points.Length > MaxBatchPoints ||
                gesture.input.Count + request.points.Length > MaxGesturePoints)
                return FormatGestureReply("drawing-error", gesture.id, gesture.pose.id, "point_count");

            foreach (var point in request.points)
            {
                if (!IsDrawable(point))
                    return FormatGestureReply("drawing-error", gesture.id, gesture.pose.id, "outside_video");
            }

            foreach (var point in request.points)
                AddGesturePoint(gesture, point);

            gesture.lastBatch = batch;
            RefreshPreview(gesture, batch, receivedMs);
            return null;
        }

        private void AddGesturePoint(Gesture gesture, ImagePoint point)
        {
            gesture.input.Add(point);
            if (gesture.anchored)
                AppendAnchorPoint(gesture.path, gesture.pose, point.UV);
            else
                gesture.path.Add(ScreenPosition(point));
        }

        private string FinishGesture(AnnotationRequest request)
        {
            var gesture = activeGesture;
            if (gesture == null || request.strokeId != gesture.id)
            {
                string error = GestureError(request.strokeId);
                return request.strokeId == lastGestureId && lastGestureMode == "screen"
                    ? RejectScreen(error, request.strokeId)
                    : RejectAnchor(-1, error, request.strokeId);
            }

            gesture.path.CloseSegment();
            if (gesture.input.Count < 2 || gesture.path.segments.Count == 0)
            {
                string error = gesture.input.Count < 2 ? "point_count" : "missed_valve";
                DiscardGesture(error);
                return gesture.anchored ? RejectAnchor(gesture.pose.id, error, gesture.id) : RejectScreen(error, gesture.id);
            }

            Vector3 offset = gesture.anchored ? valve.Normal * StrokeOffsetM : Vector3.zero;
            var positions = new Vector3[gesture.path.segments.Count][];
            float maxErrorCm = 0f;
            for (int segmentIndex = 0; segmentIndex < positions.Length; segmentIndex++)
            {
                var segment = gesture.path.segments[segmentIndex];
                positions[segmentIndex] = new Vector3[segment.Count];
                for (int index = 0; index < segment.Count; index++)
                {
                    Vector3 point = segment[index];
                    if (gesture.anchored)
                        maxErrorCm = Mathf.Max(maxErrorCm, valve.ErrorCm(point));

                    positions[segmentIndex][index] = point + offset;
                }
            }

            if (gesture.dot != null)
            {
                gesture.dot.SetActive(false);
                UnityEngine.Object.Destroy(gesture.dot);
            }

            activeGesture = null;
            var screenInput = gesture.anchored ? null : gesture.input.ToArray();
            var stroke = CommitStroke(positions, gesture.pose, gesture.anchored, gesture.path.clipped, screenInput, gesture);
            return gesture.anchored
                ? BuildAnchorResult(stroke, maxErrorCm, gesture.id)
                : BuildScreenReport(stroke, "screen-result", gesture.id);
        }

        private string CancelGesture(AnnotationRequest request)
        {
            if (activeGesture == null || request.strokeId != activeGesture.id)
                return FormatGestureReply("drawing-error", request.strokeId, -1, GestureError(request.strokeId));

            int frameId = activeGesture.pose.id;
            DiscardGesture("cancelled");
            return FormatGestureReply("stroke-cancelled", request.strokeId, frameId, "cancelled");
        }

        private string GestureError(int id) => id == lastGestureId ? lastGestureError ?? "no_active_stroke" : "no_active_stroke";

        private string FormatGestureReply(string type, int id, int frameId, string error = null)
        {
            return JsonUtility.ToJson(new GestureReply
            {
                type = type, strokeId = id, frameId = frameId, strokeCount = strokes.Count,
                accepted = error == null, error = error
            });
        }

        private void DiscardGesture(string error)
        {
            if (activeGesture == null)
                return;

            var gesture = activeGesture;
            activeGesture = null;
            lastGestureError = error;
            gesture.root.SetActive(false);
            UnityEngine.Object.Destroy(gesture.root);
        }

        private void ExpireGesture()
        {
            if (activeGesture == null || Time.realtimeSinceStartupAsDouble < activeGesture.deadline)
                return;

            var expired = activeGesture;
            const string error = "stroke_timeout";
            DiscardGesture(error);
            gestureReplies.Enqueue(new GestureReply
            {
                type = "stroke-cancelled", strokeId = expired.id, frameId = expired.pose.id,
                strokeCount = strokes.Count, error = error
            });
        }

        private void RefreshPreview(Gesture gesture, int batch, double receivedMs)
        {
            bool changed = false;
            Vector3 witness = default;
            Vector3 offset = gesture.anchored ? valve.Normal * StrokeOffsetM : Vector3.zero;
            int visibleSegment = 0;
            foreach (var segment in gesture.path.segments)
            {
                if (segment.Count < 2)
                    continue;

                if (visibleSegment == gesture.lines.Count)
                    gesture.lines.Add(CreateStrokeLine(gesture.root.transform, gesture.anchored));

                var line = gesture.lines[visibleSegment++];
                if (line.positionCount == segment.Count)
                    continue;

                line.positionCount = segment.Count;
                for (int index = 0; index < segment.Count; index++)
                    line.SetPosition(index, segment[index] + offset);

                changed = true;
                witness = segment[segment.Count - 1] + offset;
            }

            var singleton = gesture.path.current;
            if (singleton != null && singleton.Count == 1)
            {
                if (gesture.dot == null)
                    gesture.dot = CreatePreviewDot(gesture);

                Vector3 dotPosition = singleton[0] + offset;
                Transform dotTransform = gesture.dot.transform;
                Vector3 oldPosition = gesture.anchored ? dotTransform.position : dotTransform.localPosition;
                if (!gesture.dot.activeSelf || oldPosition != dotPosition)
                {
                    if (gesture.anchored)
                        dotTransform.position = dotPosition;
                    else
                        dotTransform.localPosition = dotPosition;

                    gesture.dot.SetActive(true);
                    changed = true;
                    witness = dotPosition;
                }
            }
            else if (gesture.dot != null)
            {
                gesture.dot.SetActive(false);
            }

            if (!latencyDiagnostics || !changed)
                return;

            if (pendingRender.Count == MaxGesturePoints)
                pendingRender.RemoveAt(0);

            pendingRender.Add(new RenderSample
                { gesture = gesture, batch = batch, receivedMs = receivedMs, witness = witness });
        }

        private GameObject CreatePreviewDot(Gesture gesture)
        {
            if (previewDotMesh == null)
            {
                const int sides = 12;
                var positions = new Vector3[sides + 1];
                var indices = new int[sides * 6];
                for (int side = 0; side < sides; side++)
                {
                    float angle = side * (2f * Mathf.PI / sides);
                    int current = side + 1;
                    int next = (side + 1) % sides + 1;
                    positions[current] = new Vector3(Mathf.Cos(angle), Mathf.Sin(angle), 0f);
                    int first = side * 6;
                    indices[first + 1] = current;
                    indices[first + 2] = next;
                    indices[first + 4] = next;
                    indices[first + 5] = current;
                }

                previewDotMesh = new Mesh { name = "LinkVR Preview Point", vertices = positions, triangles = indices };
                previewDotMesh.RecalculateBounds();
            }

            var dot = new GameObject("Tentative Stroke Point");
            dot.SetActive(false);
            dot.transform.SetParent(gesture.root.transform, false);
            dot.transform.localScale = Vector3.one * (gesture.anchored ? 0.018f : 0.022f);
            dot.AddComponent<MeshFilter>().sharedMesh = previewDotMesh;
            var renderer = dot.AddComponent<MeshRenderer>();
            renderer.sharedMaterial = gesture.anchored ? strokeMaterial : screenMaterial;
            renderer.shadowCastingMode = ShadowCastingMode.Off;
            renderer.receiveShadows = false;
            return dot;
        }

        private string ApplyAnnotationCommand(string action)
        {
            bool accepted = activeGesture == null;
            string error = accepted ? null : "stroke_in_progress";
            if (accepted && action == "clear")
                ClearStrokes();
            else if (accepted && strokes.Count > 0)
            {
                RemoveStroke(strokes[strokes.Count - 1]);
                strokes.RemoveAt(strokes.Count - 1);
                nextAnchorStateAt = nextScreenStateAt = 0.0;
            }
            else if (accepted)
            {
                accepted = false;
                error = "no_strokes";
            }

            return JsonUtility.ToJson(new AnnotationCommand
            {
                action = action,
                accepted = accepted,
                error = error,
                strokeCount = strokes.Count
            });
        }

        private List<Vector3[]> ClipStroke(FramePose pose, ImagePoint[] points, out bool clipped)
        {
            var path = new StrokePath();
            foreach (var point in points)
                AppendAnchorPoint(path, pose, point.UV);

            path.CloseSegment();
            clipped = path.clipped;
            return path.segments.ConvertAll(segment => segment.ToArray());
        }

        private void AppendAnchorPoint(StrokePath path, FramePose pose, Vector2 uv)
        {
            bool hit = TryHit(pose, uv, out Vector3 point);
            path.clipped |= !hit;
            if (hit)
            {
                if (path.hasPrevious && !path.previousHit)
                {
                    Vector3 entry = FindEdge(pose, uv, point, path.previousUv);
                    if ((entry - point).sqrMagnitude > 0.00000001f)
                        path.Add(entry);
                }

                path.Add(point);
            }
            else if (path.previousHit)
            {
                Vector3 exit = FindEdge(pose, path.previousUv, path.previousPoint, uv);
                if ((exit - path.previousPoint).sqrMagnitude > 0.00000001f)
                    path.Add(exit);

                path.CloseSegment();
            }
            else if (path.hasPrevious && TryFindInterior(pose, path.previousUv, uv, out Vector2 insideUv, out Vector3 insidePoint))
            {
                Vector3 entry = FindEdge(pose, insideUv, insidePoint, path.previousUv);
                Vector3 exit = FindEdge(pose, insideUv, insidePoint, uv);
                if ((exit - entry).sqrMagnitude > 0.00000001f)
                {
                    path.Add(entry);
                    path.Add(exit);
                    path.CloseSegment();
                }
            }

            path.hasPrevious = true;
            path.previousUv = uv;
            path.previousPoint = point;
            path.previousHit = hit;
        }

        private bool TryHit(FramePose pose, Vector2 uv, out Vector3 point)
        {
            bool hit = valve.Target.Raycast(pose.RayThrough(uv), out RaycastHit raycast, 10f);
            point = raycast.point;
            return hit;
        }

        private Vector3 FindEdge(FramePose pose, Vector2 inside, Vector3 point, Vector2 outside)
        {
            // Keep the endpoint on the collider while converging on the visible edge.
            for (int step = 0; step < 12; step++)
            {
                Vector2 middle = (inside + outside) * 0.5f;
                if (TryHit(pose, middle, out Vector3 hit))
                {
                    inside = middle;
                    point = hit;
                }
                else
                {
                    outside = middle;
                }
            }

            return point;
        }

        private bool TryFindInterior(FramePose pose, Vector2 from, Vector2 to, out Vector2 uv, out Vector3 point)
        {
            uv = default;
            point = default;
            if (valve.Target is not BoxCollider box)
                return false;

            // A sparse segment can cross the convex box even if both input rays miss it.
            var corners = new Vector2[8];
            Vector3 half = box.size * 0.5f;
            for (int corner = 0; corner < corners.Length; corner++)
            {
                var offset = new Vector3((corner & 1) == 0 ? -half.x : half.x,
                    (corner & 2) == 0 ? -half.y : half.y, (corner & 4) == 0 ? -half.z : half.z);
                var projected = pose.Project(box.transform.TransformPoint(box.center + offset));
                if (projected == null)
                    return false;

                corners[corner] = projected.UV;
            }

            Vector2 direction = to - from;
            float first = 1f;
            float last = 0f;
            for (int corner = 0; corner < corners.Length; corner++)
            {
                for (int axis = 1; axis <= 4; axis *= 2)
                {
                    if ((corner & axis) != 0)
                        continue;

                    Vector2 edge = corners[corner | axis] - corners[corner];
                    float denominator = Cross(direction, edge);
                    if (Mathf.Abs(denominator) < 0.00000001f)
                        continue;

                    Vector2 offset = corners[corner] - from;
                    float alongStroke = Cross(offset, edge) / denominator;
                    float alongEdge = Cross(offset, direction) / denominator;
                    if (alongStroke >= 0f && alongStroke <= 1f && alongEdge >= 0f && alongEdge <= 1f)
                    {
                        first = Mathf.Min(first, alongStroke);
                        last = Mathf.Max(last, alongStroke);
                    }
                }
            }

            if (first >= last)
                return false;

            uv = Vector2.Lerp(from, to, (first + last) * 0.5f);
            return TryHit(pose, uv, out point);
        }

        private static float Cross(Vector2 first, Vector2 second) => first.x * second.y - first.y * second.x;

        private CommittedStroke CommitStroke(IReadOnlyList<Vector3[]> segments, FramePose pose,
            bool anchored, bool clipped = false, ImagePoint[] screenInput = null, Gesture gesture = null)
        {
            var root = gesture?.root ?? CreateStrokeRoot(anchored);
            var stroke = new CommittedStroke
            {
                id = ++nextStrokeId,
                anchored = anchored,
                root = root,
                origin = pose,
                screenInput = screenInput,
                lines = new LineRenderer[segments.Count],
                segmentPointCounts = new int[segments.Count],
                clipped = clipped
            };
            var allPoints = new List<Vector3>();
            for (int index = 0; index < segments.Count; index++)
            {
                var points = segments[index];
                LineRenderer line = gesture != null && index < gesture.lines.Count ? gesture.lines[index] :
                    CreateStrokeLine(root.transform, anchored);
                line.positionCount = points.Length;
                line.SetPositions(points);
                stroke.lines[index] = line;
                stroke.segmentPointCounts[index] = points.Length;
                allPoints.AddRange(points);
            }

            stroke.points = allPoints.ToArray();
            strokes.Add(stroke);
            if (anchored)
                nextAnchorStateAt = 0.0;
            else
                nextScreenStateAt = 0.0;

            return stroke;
        }

        private GameObject CreateStrokeRoot(bool anchored)
        {
            var root = new GameObject(anchored ? "LinkVR Anchored Stroke" : "LinkVR Screen Stroke");
            root.transform.SetParent(anchored ? valve.transform : camera.transform, false);
            return root;
        }

        private LineRenderer CreateStrokeLine(Transform parent, bool anchored)
        {
            var line = new GameObject("Stroke Segment");
            line.transform.SetParent(parent, false);
            var renderer = line.AddComponent<LineRenderer>();
            renderer.positionCount = 0;
            renderer.useWorldSpace = anchored;
            renderer.sharedMaterial = anchored ? strokeMaterial : screenMaterial;
            renderer.widthMultiplier = anchored ? 0.009f : 0.030f;
            if (!anchored)
                renderer.alignment = LineAlignment.TransformZ;

            renderer.numCornerVertices = 3;
            renderer.numCapVertices = 3;
            renderer.shadowCastingMode = ShadowCastingMode.Off;
            renderer.receiveShadows = false;
            return renderer;
        }

        public string TakeState()
        {
            ExpireGesture();
            if (gestureReplies.Count > 0)
                return JsonUtility.ToJson(gestureReplies.Dequeue());

            if (rendered.Count > 0)
            {
                var sample = rendered.Dequeue();
                return JsonUtility.ToJson(new DrawingRender
                {
                    strokeId = sample.gesture.id,
                    phase = sample.batch == 0 ? "first" : "points",
                    batch = sample.batch,
                    frameId = sample.frameId,
                    mode = sample.gesture.mode,
                    renderedMs = sample.renderedMs,
                    renderElapsedMs = sample.renderedMs - sample.receivedMs
                });
            }

            if (strokes.Count == 0 || !latestPose.valid)
                return null;

            double now = Time.realtimeSinceStartupAsDouble;
            if (now >= nextAnchorStateAt)
            {
                nextAnchorStateAt = now + StateIntervalSeconds;
                var anchor = strokes.FindLast(stroke => stroke.anchored);
                if (anchor != null)
                    return BuildAnchorState(anchor);
            }

            if (now >= nextScreenStateAt)
            {
                nextScreenStateAt = now + StateIntervalSeconds;
                var screen = strokes.FindLast(stroke => !stroke.anchored);
                if (screen != null)
                    return BuildScreenReport(screen, "screen-state");
            }

            return null;
        }

        private string BuildAnchorState(CommittedStroke stroke)
        {
            var anchorPose = stroke.origin;
            var visibleCenter = latestPose.Project(valve.Center);
            Vector3 right = valve.transform.right * valve.Radius;
            Vector3 up = valve.transform.up * valve.Radius;
            var state = new AnchorState
            {
                strokeCount = strokes.Count,
                strokeId = stroke.id,
                frameId = latestPose.id,
                anchorFrameId = anchorPose.id,
                originalPosition = anchorPose.position,
                originalRotation = anchorPose.rotation,
                capturePosition = latestPose.position,
                captureRotation = latestPose.rotation,
                positionOffsetM = Vector3.Distance(anchorPose.position, latestPose.position),
                rotationOffsetDeg = Quaternion.Angle(anchorPose.rotation, latestPose.rotation),
                distanceM = Vector3.Distance(latestPose.position, valve.Center),
                valveCenter = visibleCenter,
                valveVisible = visibleCenter != null && visibleCenter.IsInFrame,
                valveRing = new[]
                {
                    latestPose.Project(valve.Center + right), latestPose.Project(valve.Center + up),
                    latestPose.Project(valve.Center - right), latestPose.Project(valve.Center - up)
                },
                projectedStroke = new ImagePoint[stroke.points.Length],
                worldPoints = new Vector3[stroke.points.Length],
                segmentPointCounts = stroke.segmentPointCounts,
                clipped = stroke.clipped
            };

            Vector3 depthOffset = valve.Normal * StrokeOffsetM;
            int index = 0;
            foreach (var line in stroke.lines)
            {
                for (int vertex = 0; vertex < line.positionCount; vertex++, index++)
                {
                    Vector3 worldPoint = line.GetPosition(vertex);
                    state.worldPoints[index] = worldPoint;
                    state.projectedStroke[index] = latestPose.Project(worldPoint);
                    state.maxErrorCm = Mathf.Max(state.maxErrorCm, valve.ErrorCm(worldPoint - depthOffset));
                    state.worldDriftCm = Mathf.Max(state.worldDriftCm, Vector3.Distance(worldPoint, stroke.points[index]) * 100f);
                }
            }

            return JsonUtility.ToJson(state);
        }

        private string BuildScreenReport(CommittedStroke stroke, string type, int gestureId = 0)
        {
            var report = new ScreenReport
            {
                type = type,
                accepted = true,
                strokeCount = strokes.Count,
                strokeId = stroke.id,
                gestureId = gestureId,
                frameId = latestPose.id,
                points = stroke.points.Length,
                capturePosition = latestPose.position,
                captureRotation = latestPose.rotation,
                positionOffsetM = Vector3.Distance(stroke.origin.position, latestPose.position),
                rotationOffsetDeg = Quaternion.Angle(stroke.origin.rotation, latestPose.rotation),
                localPoints = new Vector3[stroke.points.Length],
                worldPoints = new Vector3[stroke.points.Length],
                projectedStroke = new ImagePoint[stroke.points.Length]
            };

            stroke.lines[0].GetPositions(report.localPoints);
            for (int index = 0; index < report.points; index++)
            {
                Vector3 world = latestPose.localToWorld.MultiplyPoint3x4(report.localPoints[index]);
                report.worldPoints[index] = world;
                ImagePoint projected = latestPose.Project(world);
                report.projectedStroke[index] = projected;
                if (projected != null)
                {
                    report.maxScreenDriftUv = Mathf.Max(report.maxScreenDriftUv,
                        Vector2.Distance(projected.UV, stroke.screenInput[index].UV));
                }
            }

            return JsonUtility.ToJson(report);
        }

        private static void RemoveStroke(CommittedStroke stroke)
        {
            stroke.root.SetActive(false);
            UnityEngine.Object.Destroy(stroke.root);
        }

        private void ClearStrokes()
        {
            foreach (var stroke in strokes)
                RemoveStroke(stroke);

            strokes.Clear();
        }

        public void CancelActiveGesture()
        {
            DiscardGesture("disconnected");
            pendingRender.Clear();
            rendered.Clear();
            gestureReplies.Clear();
        }

        public void Dispose()
        {
            RenderPipelineManager.beginCameraRendering -= BeginCapture;
            RenderPipelineManager.endCameraRendering -= EndCapture;
            frameCounter?.Dispose();
            CancelActiveGesture();
            ClearStrokes();
            if (barcode != null)
            {
                barcode.forceRenderingOff = true;
                UnityEngine.Object.Destroy(barcode.gameObject);
            }

            if (valve != null)
                UnityEngine.Object.Destroy(valve.gameObject);

            UnityEngine.Object.Destroy(barcodeMesh);
            UnityEngine.Object.Destroy(barcodeTexture);
            UnityEngine.Object.Destroy(barcodeMaterial);
            UnityEngine.Object.Destroy(strokeMaterial);
            UnityEngine.Object.Destroy(previewDotMesh);
        }
    }
}
#endif
