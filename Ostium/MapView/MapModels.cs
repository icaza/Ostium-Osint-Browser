using Newtonsoft.Json;
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;

namespace Ostium.MapView
{
    public struct GeoPoint
    {
        public GeoPoint(double lat, double lng)
        {
            Lat = lat;
            Lng = lng;
        }

        public double Lat { get; }
        public double Lng { get; }

        // NaN fails every comparison, so it is rejected too.
        public bool IsValid => Lat >= -90 && Lat <= 90 && Lng >= -180 && Lng <= 180;

        public static bool TryParse(string lat, string lng, out GeoPoint point)
        {
            point = default(GeoPoint);

            if (!double.TryParse(lat?.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out double latValue) ||
                !double.TryParse(lng?.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out double lngValue))
                return false;

            point = new GeoPoint(latValue, lngValue);
            return point.IsValid;
        }

        // "lat, lng": the line format of the route project files.
        public override string ToString() =>
            Lat.ToString(CultureInfo.InvariantCulture) + ", " + Lng.ToString(CultureInfo.InvariantCulture);

        internal double[] ToLngLat() => new[] { Lng, Lat };
    }

    public enum MarkerColor { Red, Blue }

    public enum TooltipMode { Always, Hover }

    public enum TooltipStyle { Yellow, Dark, Plain }

    public sealed class MapMarker
    {
        public MapMarker(GeoPoint position, string text, MarkerColor color, TooltipMode mode, TooltipStyle style)
        {
            At = position.ToLngLat();
            Text = text ?? string.Empty;
            Color = color == MarkerColor.Blue ? "blue" : "red";
            Tip = mode == TooltipMode.Always ? "always" : "hover";
            Style = style.ToString().ToLowerInvariant();
        }

        [JsonProperty("at")] public double[] At { get; }
        [JsonProperty("text")] public string Text { get; }
        [JsonProperty("color")] public string Color { get; }
        [JsonProperty("tip")] public string Tip { get; }
        [JsonProperty("style")] public string Style { get; }
        [JsonIgnore] public bool IsProject { get; set; }
    }

    public sealed class MapLine
    {
        public MapLine(IEnumerable<GeoPoint> points, string color = "#e00000", int width = 3)
        {
            Points = points.Select(p => p.ToLngLat()).ToList();
            Color = color;
            Width = width;
        }

        [JsonProperty("points")] public List<double[]> Points { get; }
        [JsonProperty("color")] public string Color { get; }
        [JsonProperty("width")] public int Width { get; }
        [JsonIgnore] public bool IsProject { get; set; }
    }

    public sealed class MapArea
    {
        public MapArea(IEnumerable<GeoPoint> points, string color)
        {
            Points = points.Select(p => p.ToLngLat()).ToList();
            Color = color;
        }

        [JsonProperty("points")] public List<double[]> Points { get; }
        [JsonProperty("color")] public string Color { get; }
    }

    public sealed class MapData
    {
        [JsonProperty("markers")] public List<MapMarker> Markers { get; } = new List<MapMarker>();
        [JsonProperty("lines")] public List<MapLine> Lines { get; } = new List<MapLine>();
        [JsonProperty("areas")] public List<MapArea> Areas { get; } = new List<MapArea>();

        public void Add(MapData other)
        {
            Markers.AddRange(other.Markers);
            Lines.AddRange(other.Lines);
            Areas.AddRange(other.Areas);
        }

        // Replaces what belongs to the open project and keeps the rest (double-click markers).
        public void ReplaceProject(MapData project)
        {
            Markers.RemoveAll(m => m.IsProject);
            Lines.RemoveAll(l => l.IsProject);
            project.Markers.ForEach(m => m.IsProject = true);
            project.Lines.ForEach(l => l.IsProject = true);
            Add(project);
        }

        public void Clear()
        {
            Markers.Clear();
            Lines.Clear();
            Areas.Clear();
        }
    }

    public sealed class TileSource
    {
        [JsonProperty("name")] public string Name { get; set; }
        [JsonProperty("url")] public string Url { get; set; }
        [JsonProperty("maxZoom")] public int MaxZoom { get; set; }
        [JsonProperty("attribution")] public string Attribution { get; set; }
        [JsonProperty("attributionUrl")] public string AttributionUrl { get; set; }

        public bool IsValid =>
            !string.IsNullOrWhiteSpace(Name) &&
            !string.IsNullOrWhiteSpace(Attribution) &&
            MaxZoom >= 1 && MaxZoom <= 22 &&
            Url != null && Url.Contains("{z}") && Url.Contains("{x}") && Url.Contains("{y}") &&
            MapSettings.IsHttps(Url.Replace("{z}", "0").Replace("{x}", "0").Replace("{y}", "0")) &&
            MapSettings.IsHttps(AttributionUrl);
    }

    public sealed class MapSettings
    {
        [JsonProperty("tileSources")] public List<TileSource> TileSources { get; set; }

        // Empty = keyword search disabled. See the provider's usage policy before setting it.
        [JsonProperty("geocoderUrl")] public string GeocoderUrl { get; set; }

        internal static bool IsHttps(string url) =>
            Uri.TryCreate(url, UriKind.Absolute, out Uri uri) && uri.Scheme == Uri.UriSchemeHttps;

        // A missing file gives the defaults; a broken one throws so that the user knows.
        public static MapSettings Load(string path)
        {
            MapSettings settings = File.Exists(path)
                ? JsonConvert.DeserializeObject<MapSettings>(File.ReadAllText(path, Encoding.UTF8))
                : null;

            settings = settings ?? new MapSettings();
            settings.TileSources = (settings.TileSources ?? new List<TileSource>())
                .Where(t => t != null && t.IsValid)
                .ToList();

            if (settings.TileSources.Count == 0)
            {
                settings.TileSources.Add(new TileSource
                {
                    Name = "OpenStreetMap",
                    Url = "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
                    MaxZoom = 19,
                    Attribution = "© OpenStreetMap contributors",
                    AttributionUrl = "https://www.openstreetmap.org/copyright"
                });
            }

            settings.GeocoderUrl = IsHttps(settings.GeocoderUrl) ? settings.GeocoderUrl : string.Empty;
            return settings;
        }
    }
}
