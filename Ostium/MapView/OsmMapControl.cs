using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Ostium.MapView
{
    public sealed class GeoPointEventArgs : EventArgs
    {
        public GeoPointEventArgs(GeoPoint point) { Point = point; }
        public GeoPoint Point { get; }
    }

    // Replacement for GMapControl: a WebView2 showing a local MapLibre page.
    // The control owns the map state, so it can be set before the page exists.
    public sealed class OsmMapControl : UserControl
    {
        const string HostName = "ostium-map.example"; // reserved domain, never resolves
        const string Origin = "https://" + HostName + "/";
        const string PageUrl = Origin + "index.html";

        readonly WebView2 web;
        readonly MapData data = new MapData();
        readonly Dictionary<int, TaskCompletionSource<JObject>> searches =
            new Dictionary<int, TaskCompletionSource<JObject>>();

        MapSettings settings;
        TaskCompletionSource<bool> pageReady;
        Task initialization;
        bool configured;
        bool ready;
        int searchId;

        GeoPoint position = new GeoPoint(48.8589507, 2.2775175);
        int zoom = 3;
        double bearing;
        int tileIndex;
        bool negativeMode;
        bool showCenter = true;

        public event EventHandler PositionChanged;
        public event EventHandler ZoomChanged;
        public event EventHandler<GeoPointEventArgs> PointClicked;
        public event EventHandler<GeoPointEventArgs> PointDoubleClicked;
        public event EventHandler<string> LinkRequested;
        public event EventHandler<string> PageError;

        public OsmMapControl()
        {
            BackColor = Color.FromArgb(36, 39, 46);
            web = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = BackColor };
            Controls.Add(web);
        }

        // ------------------------------------------------------------ state

        [Browsable(false), DesignerSerializationVisibility(DesignerSerializationVisibility.Hidden)]
        public GeoPoint Position => position;

        [Browsable(false), DesignerSerializationVisibility(DesignerSerializationVisibility.Hidden)]
        public int ZoomLevel => zoom;

        [Browsable(false), DesignerSerializationVisibility(DesignerSerializationVisibility.Hidden)]
        public bool NegativeMode
        {
            get => negativeMode;
            set
            {
                negativeMode = value;
                Post(new { type = "negative", on = value });
            }
        }

        [Browsable(false), DesignerSerializationVisibility(DesignerSerializationVisibility.Hidden)]
        public bool ShowCenter
        {
            get => showCenter;
            set
            {
                showCenter = value;
                Post(new { type = "cross", on = value });
            }
        }

        [Browsable(false), DesignerSerializationVisibility(DesignerSerializationVisibility.Hidden)]
        public int TileIndex
        {
            get => tileIndex;
            set
            {
                if (settings == null || value < 0 || value >= settings.TileSources.Count)
                    return;

                tileIndex = value;
                Post(new { type = "tiles", index = value });
            }
        }

        [Browsable(false)]
        public IList<string> TileNames =>
            settings?.TileSources.Select(t => t.Name).ToList() ?? new List<string>();

        [Browsable(false)]
        public bool SearchEnabled => !string.IsNullOrEmpty(settings?.GeocoderUrl);

        public void SetView(GeoPoint point, int? newZoom = null)
        {
            if (!point.IsValid)
                return;

            UpdateView(point, newZoom ?? zoom);
            Post(new { type = "view", lat = position.Lat, lng = position.Lng, zoom });
        }

        public void Add(MapData items, bool fit = false)
        {
            data.Add(items);
            PostData(fit);
        }

        public void Add(MapMarker marker)
        {
            data.Markers.Add(marker);
            PostData(false);
        }

        public void SetProject(MapData project)
        {
            data.ReplaceProject(project);
            PostData(false);
        }

        public void Clear()
        {
            data.Clear();
            PostData(false);
        }

        public async Task<byte[]> CapturePngAsync()
        {
            if (!ready)
                return null;

            using (var stream = new MemoryStream())
            {
                await web.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, stream);
                return stream.ToArray();
            }
        }

        // Returns null when the place is unknown. Call only on an explicit user action.
        public async Task<GeoPoint?> FindPlaceAsync(string query)
        {
            if (!ready || !SearchEnabled)
                throw new InvalidOperationException("Keyword search is not available.");

            int id = ++searchId;
            var completion = new TaskCompletionSource<JObject>();
            searches[id] = completion;

            try
            {
                Post(new { type = "geocode", id, query });

                if (await Task.WhenAny(completion.Task, Task.Delay(20000)) != completion.Task)
                    throw new TimeoutException("The geocoder did not answer.");

                JObject answer = completion.Task.Result;

                if ((string)answer["error"] is string error)
                    throw new InvalidOperationException(error);

                if (answer.Value<bool?>("found") != true)
                    return null;

                var point = new GeoPoint(answer.Value<double>("lat"), answer.Value<double>("lng"));
                return point.IsValid ? point : (GeoPoint?)null;
            }
            finally
            {
                searches.Remove(id);
            }
        }

        // ------------------------------------------------------------ start

        // Creates the browser on first use only (no memory spent while the map is not opened).
        public Task InitializeAsync(CoreWebView2Environment environment, string directory, string userAgent)
        {
            if (initialization == null || initialization.IsFaulted || initialization.IsCanceled)
                initialization = StartAsync(environment, directory, userAgent);

            return initialization;
        }

        async Task StartAsync(CoreWebView2Environment environment, string directory, string userAgent)
        {
            string webDirectory = Path.Combine(directory, "web");

            if (!File.Exists(Path.Combine(webDirectory, "index.html")))
                throw new FileNotFoundException("Map files are missing in " + webDirectory);

            settings = MapSettings.Load(Path.Combine(directory, "map-config.json"));

            // Same environment as the other tabs: shared browser process and proxy settings.
            await web.EnsureCoreWebView2Async(environment);

            pageReady = new TaskCompletionSource<bool>();

            if (!configured)
            {
                Configure(web.CoreWebView2, webDirectory, userAgent);
                configured = true;
            }

            web.CoreWebView2.Navigate(PageUrl);

            if (await Task.WhenAny(pageReady.Task, Task.Delay(15000)) != pageReady.Task)
                throw new TimeoutException("The map page did not start. Update the Microsoft Edge WebView2 Runtime.");
        }

        void Configure(CoreWebView2 core, string webDirectory, string userAgent)
        {
            CoreWebView2Settings options = core.Settings;
            options.UserAgent = userAgent; // required by the OSM usage policies
            options.AreDevToolsEnabled = false;
            options.AreDefaultContextMenusEnabled = false;
            options.AreDefaultScriptDialogsEnabled = false;
            options.AreBrowserAcceleratorKeysEnabled = false;
            options.AreHostObjectsAllowed = false;
            options.IsGeneralAutofillEnabled = false;
            options.IsPasswordAutosaveEnabled = false;
            options.IsStatusBarEnabled = false;
            options.IsSwipeNavigationEnabled = false;
            options.IsZoomControlEnabled = false;

            core.SetVirtualHostNameToFolderMapping(HostName, webDirectory,
                CoreWebView2HostResourceAccessKind.DenyCors);

            core.WebMessageReceived += OnWebMessage;
            core.NavigationStarting += (s, e) =>
            {
                if (e.Uri == PageUrl)
                    return;

                e.Cancel = true;
                RequestLink(e.Uri);
            };
            core.NewWindowRequested += (s, e) =>
            {
                e.Handled = true;
                RequestLink(e.Uri);
            };
            core.PermissionRequested += (s, e) => e.State = CoreWebView2PermissionState.Deny;
            core.DownloadStarting += (s, e) => e.Cancel = true;
            core.ProcessFailed += (s, e) =>
            {
                if (e.ProcessFailedKind != CoreWebView2ProcessFailedKind.RenderProcessExited)
                    return;

                ready = false;
                Defer(() => core.Reload());
            };
        }

        // Only the attribution and "report an issue" links may leave the map.
        void RequestLink(string url)
        {
            if (!Uri.TryCreate(url, UriKind.Absolute, out Uri uri) || uri.Scheme != Uri.UriSchemeHttps)
                return;

            bool allowed = uri.Host == "www.openstreetmap.org" ||
                           settings.TileSources.Any(t => new Uri(t.AttributionUrl).Host == uri.Host);

            if (allowed)
                Defer(() => LinkRequested?.Invoke(this, uri.AbsoluteUri));
        }

        // ------------------------------------------------------------ messages

        void Post(object message)
        {
            if (ready)
                web.CoreWebView2.PostWebMessageAsJson(JsonConvert.SerializeObject(message));
        }

        void PostData(bool fit) => Post(new { type = "data", data, fit });

        // Handlers may open dialogs: never run them inside a WebView2 event (reentrancy).
        void Defer(Action action)
        {
            if (IsHandleCreated && !IsDisposed)
                BeginInvoke(action);
        }

        void OnWebMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            if (!e.Source.StartsWith(Origin, StringComparison.Ordinal))
                return;

            try
            {
                JObject message = JObject.Parse(e.WebMessageAsJson);

                switch ((string)message["type"])
                {
                    case "ready":
                        OnPageReady();
                        break;

                    case "view":
                        bearing = message.Value<double>("bearing");
                        GeoPoint center = ReadPoint(message);
                        if (center.IsValid)
                            UpdateView(center, message.Value<int>("zoom"));
                        break;

                    case "click":
                        RaisePoint(message, PointClicked);
                        break;

                    case "dblclick":
                        RaisePoint(message, PointDoubleClicked);
                        break;

                    case "geocodeResult":
                        if (searches.TryGetValue(message.Value<int>("id"), out TaskCompletionSource<JObject> search))
                            search.TrySetResult(message);
                        break;

                    case "error":
                        string text = (string)message["message"];
                        Defer(() => PageError?.Invoke(this, text));
                        break;
                }
            }
            catch (Exception ex)
            {
                string text = ex.Message;
                Defer(() => PageError?.Invoke(this, text));
            }
        }

        void OnPageReady()
        {
            ready = true;

            Post(new
            {
                type = "init",
                tiles = settings.TileSources,
                tileIndex,
                geocoderUrl = settings.GeocoderUrl,
                center = new[] { position.Lng, position.Lat },
                zoom,
                bearing,
                negative = negativeMode,
                cross = showCenter,
                data
            });

            pageReady.TrySetResult(true);
        }

        // 7 decimals (about 1 cm): removes the floating point noise of the page.
        static GeoPoint ReadPoint(JObject message) =>
            new GeoPoint(Math.Round(message.Value<double>("lat"), 7), Math.Round(message.Value<double>("lng"), 7));

        void RaisePoint(JObject message, EventHandler<GeoPointEventArgs> handler)
        {
            GeoPoint point = ReadPoint(message);

            if (point.IsValid && handler != null)
                Defer(() => handler(this, new GeoPointEventArgs(point)));
        }

        void UpdateView(GeoPoint point, int newZoom)
        {
            newZoom = Math.Max(1, Math.Min(20, newZoom));
            bool moved = point.Lat != position.Lat || point.Lng != position.Lng;
            bool zoomed = newZoom != zoom;

            position = point;
            zoom = newZoom;

            if (moved)
                PositionChanged?.Invoke(this, EventArgs.Empty);
            if (zoomed)
                ZoomChanged?.Invoke(this, EventArgs.Empty);
        }
    }
}
