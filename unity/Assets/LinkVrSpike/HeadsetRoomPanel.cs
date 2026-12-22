#if LINKVR_WEBRTC_SPIKE
using System;
using UnityEngine;
using UnityEngine.InputSystem;
using UnityEngine.UI;
using UnityEngine.XR;
using XRDevice = UnityEngine.XR.InputDevice;
using XRUsages = UnityEngine.XR.CommonUsages;

namespace LinkVr.Spike
{
    internal sealed class HeadsetRoomPanel : IDisposable
    {
        internal enum Control { None, Primary, End, Share, NewRoom }

        private static readonly Color32 Background = new(17, 30, 39, 248);
        private static readonly Color32 Foreground = new(241, 248, 248, 255);
        private static readonly Color32 Muted = new(163, 186, 193, 255);
        private static readonly Color32 Accent = new(81, 231, 205, 255);
        private static readonly Color32 Secondary = new(48, 68, 79, 255);

        private readonly Camera camera;
        private readonly RectTransform panel;
        private readonly Text code, state, primaryText;
        private readonly Image primary, end;
        private bool primaryEnabled, endEnabled;
        private bool leftTrigger, rightTrigger;

        public HeadsetRoomPanel(Camera camera)
        {
            this.camera = camera;
            int uiLayer = LayerMask.NameToLayer("UI");
            var root = new GameObject("LinkVR Session Panel", typeof(RectTransform), typeof(Canvas)) { layer = uiLayer };
            var canvas = root.GetComponent<Canvas>();
            canvas.renderMode = RenderMode.WorldSpace;
            canvas.worldCamera = camera;
            panel = (RectTransform)root.transform;
            panel.SetParent(camera.transform, false);
            panel.sizeDelta = new Vector2(560f, 260f);
            panel.localPosition = new Vector3(0f, -0.36f, 1.16f);
            panel.localScale = Vector3.one * 0.00116f;

            Font font = Resources.GetBuiltinResource<Font>("LegacyRuntime.ttf");
            ImageAt(panel, "Panel background", Background, 0, 0, 560, 260);
            ImageAt(panel, "Accent", Accent, 0, 0, 560, 4);
            Label(panel, font, "Title", "Link VR", 24, 22, 15, 510, 30, Foreground, FontStyle.Bold);
            Label(panel, font, "Room code label", "CÓDIGO DE SALA", 17, 22, 64, 255, 21, Muted, FontStyle.Bold);
            code = Label(panel, font, "Room code", "—", 48, 22, 87, 255, 53, Foreground, FontStyle.Bold);
            state = Label(panel, font, "Room state", "Creando sala…", 24, 288, 62, 245, 81, Foreground, FontStyle.Normal);

            primary = ImageAt(panel, "Primary action", Secondary, 22, 158, 249, 58);
            primaryText = Label(primary.rectTransform, font, "Primary label", "Compartir", 26, 13, 6, 223, 46, Foreground, FontStyle.Bold);
            primaryText.alignment = TextAnchor.MiddleCenter;
            end = ImageAt(panel, "End action", Secondary, 289, 158, 249, 58);
            var endText = Label(end.rectTransform, font, "End label", "Terminar", 26, 13, 6, 223, 46, Foreground, FontStyle.Bold);
            endText.alignment = TextAnchor.MiddleCenter;
            Label(panel, font, "Controls", "Gatillo para pulsar  ·  S o Enter  ·  Esc o Retroceso", 16,
                22, 228, 530, 24, Muted, FontStyle.Normal);
        }

        public void Show(string roomCode, string roomState, string primaryAction, bool canPrimary, bool canEnd)
        {
            code.text = string.IsNullOrEmpty(roomCode) ? "—" : roomCode;
            state.text = roomState;
            primaryText.text = primaryAction;
            primaryEnabled = canPrimary;
            endEnabled = canEnd;
            primary.color = canPrimary ? Accent : Secondary;
            primaryText.color = canPrimary ? Background : Muted;
            end.color = canEnd ? Secondary : new Color32(30, 44, 53, 255);
        }

        public Control ReadControl()
        {
            var keys = Keyboard.current;
            if (keys != null)
            {
                if (keys.escapeKey.wasPressedThisFrame || keys.backspaceKey.wasPressedThisFrame)
                    return Control.End;
                if (keys.sKey.wasPressedThisFrame)
                    return Control.Share;
                if (keys.nKey.wasPressedThisFrame)
                    return Control.NewRoom;
                if (keys.enterKey.wasPressedThisFrame || keys.numpadEnterKey.wasPressedThisFrame)
                    return Control.Primary;
            }

            var left = ReadTrigger(InputDevices.GetDeviceAtXRNode(XRNode.LeftHand), ref leftTrigger);
            var right = ReadTrigger(InputDevices.GetDeviceAtXRNode(XRNode.RightHand), ref rightTrigger);
            return left != Control.None ? left : right;
        }

        private Control ReadTrigger(XRDevice device, ref bool held)
        {
            bool wasHeld = held;
            held = device.TryGetFeatureValue(XRUsages.triggerButton, out bool pressed) && pressed;
            if (!held || wasHeld)
                return Control.None;

            Ray ray = new Ray(camera.transform.position, camera.transform.forward);
            var trackingSpace = camera.transform.parent;
            if (trackingSpace != null && device.TryGetFeatureValue(XRUsages.devicePosition, out Vector3 position) &&
                device.TryGetFeatureValue(XRUsages.deviceRotation, out Quaternion rotation))
                ray = new Ray(trackingSpace.TransformPoint(position), trackingSpace.TransformDirection(rotation * Vector3.forward));

            var plane = new Plane(-panel.forward, panel.position);
            if (!plane.Raycast(ray, out float distance))
                return Control.None;

            Vector3 hit = ray.GetPoint(distance);
            if (primaryEnabled && Contains(primary.rectTransform, hit))
                return Control.Primary;
            return endEnabled && Contains(end.rectTransform, hit) ? Control.End : Control.None;
        }

        private static bool Contains(RectTransform target, Vector3 point) => target.rect.Contains(target.InverseTransformPoint(point));

        private static Image ImageAt(RectTransform parent, string name, Color color, float x, float y, float width, float height)
        {
            var child = new GameObject(name, typeof(RectTransform), typeof(Image)) { layer = parent.gameObject.layer };
            Place((RectTransform)child.transform, parent, x, y, width, height);
            var image = child.GetComponent<Image>();
            image.color = color;
            image.raycastTarget = false;
            return image;
        }

        private static Text Label(RectTransform parent, Font font, string name, string value, int size,
            float x, float y, float width, float height, Color color, FontStyle style)
        {
            var child = new GameObject(name, typeof(RectTransform), typeof(Text)) { layer = parent.gameObject.layer };
            Place((RectTransform)child.transform, parent, x, y, width, height);
            var label = child.GetComponent<Text>();
            label.font = font;
            label.fontStyle = style;
            label.fontSize = size;
            label.color = color;
            label.text = value;
            label.alignment = TextAnchor.MiddleLeft;
            label.raycastTarget = false;
            return label;
        }

        private static void Place(RectTransform child, RectTransform parent, float x, float y, float width, float height)
        {
            child.SetParent(parent, false);
            child.anchorMin = child.anchorMax = child.pivot = new Vector2(0f, 1f);
            child.anchoredPosition = new Vector2(x, -y);
            child.sizeDelta = new Vector2(width, height);
        }

        public void Dispose()
        {
            if (panel != null)
                UnityEngine.Object.Destroy(panel.gameObject);
        }
    }
}
#endif
