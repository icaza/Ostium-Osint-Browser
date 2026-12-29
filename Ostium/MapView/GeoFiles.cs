using Newtonsoft.Json.Linq;
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Xml;
using System.Xml.Linq;

namespace Ostium.MapView
{
    public sealed class GeoImportResult
    {
        public MapData Data { get; } = new MapData();

        // Null when the file gives no reason to change the distance box.
        public string DistanceText { get; set; }
    }

    // KML / GPX / GeoJSON readers, GPX writer and distance. No UI code here.
    public static class GeoFiles
    {
        const long MaxFileBytes = 25 * 1024 * 1024;
        const double EarthRadiusKm = 6378.137; // same value as GMap.NET
        const string GpxNamespace = "http://www.topografix.com/GPX/1/1";

        static readonly char[] Blanks = { ' ', '\t', '\r', '\n' };

        // ------------------------------------------------------------ distance

        public static double DistanceKm(IList<GeoPoint> points)
        {
            double total = 0;

            for (int i = 1; i < points.Count; i++)
            {
                double lat1 = points[i - 1].Lat * Math.PI / 180;
                double lat2 = points[i].Lat * Math.PI / 180;
                double dLat = lat2 - lat1;
                double dLng = (points[i].Lng - points[i - 1].Lng) * Math.PI / 180;

                double a = Math.Pow(Math.Sin(dLat / 2), 2) +
                           Math.Cos(lat1) * Math.Cos(lat2) * Math.Pow(Math.Sin(dLng / 2), 2);

                total += EarthRadiusKm * 2 * Math.Atan2(Math.Sqrt(a), Math.Sqrt(1 - a));
            }

            return Math.Round(total, 4);
        }

        public static string FormatDistance(IList<GeoPoint> points) =>
            DistanceKm(points).ToString(CultureInfo.InvariantCulture);

        // ------------------------------------------------------------ safe readers

        // No DTD, no external resources: map files often come from third parties.
        public static XmlReaderSettings SafeXmlSettings() => new XmlReaderSettings
        {
            DtdProcessing = DtdProcessing.Prohibit,
            XmlResolver = null,
            MaxCharactersInDocument = MaxFileBytes
        };

        static void CheckSize(string path)
        {
            if (new FileInfo(path).Length > MaxFileBytes)
                throw new InvalidDataException("The file is larger than 25 MB.");
        }

        static XDocument LoadXml(string path)
        {
            CheckSize(path);

            using (XmlReader reader = XmlReader.Create(path, SafeXmlSettings()))
                return XDocument.Load(reader);
        }

        static GeoPoint Point(string lat, string lng)
        {
            if (!GeoPoint.TryParse(lat, lng, out GeoPoint point))
                throw new FormatException("Invalid coordinates.");

            return point;
        }

        // ------------------------------------------------------------ route project (.txt)

        public static List<GeoPoint> ReadRoute(string path)
        {
            CheckSize(path);
            var points = new List<GeoPoint>();

            foreach (string line in File.ReadLines(path))
            {
                if (string.IsNullOrWhiteSpace(line))
                    continue;

                string[] parts = line.Split(',');
                if (parts.Length < 2)
                    throw new FormatException("Invalid route line.");

                points.Add(Point(parts[0], parts[1]));
            }

            return points;
        }

        // ------------------------------------------------------------ imports

        public static GeoImportResult Load(string path)
        {
            switch (Path.GetExtension(path).ToLowerInvariant())
            {
                case ".kml":
                    return LoadKml(path);
                case ".gpx":
                    return LoadGpx(path);
                case ".geojson":
                case ".json":
                    return LoadGeoJson(path);
                default:
                    throw new NotSupportedException("Unsupported file type.");
            }
        }

        static GeoImportResult LoadKml(string path)
        {
            var result = new GeoImportResult();
            XDocument kml = LoadXml(path);
            XNamespace ns = kml.Root.GetDefaultNamespace();

            foreach (XElement placemark in kml.Descendants(ns + "Placemark"))
            {
                string name = placemark.Element(ns + "name")?.Value;
                string coordinates = placemark.Descendants(ns + "coordinates").FirstOrDefault()?.Value;

                if (coordinates == null)
                    continue;

                List<GeoPoint> points = coordinates
                    .Split(Blanks, StringSplitOptions.RemoveEmptyEntries)
                    .Select(c => c.Split(','))
                    .Where(c => c.Length >= 2)
                    .Select(c => Point(c[1], c[0]))
                    .ToList();

                if (points.Count > 1)
                {
                    result.Data.Lines.Add(new MapLine(points));
                    result.DistanceText = FormatDistance(points);
                }
                else if (points.Count == 1)
                {
                    result.Data.Markers.Add(new MapMarker(points[0], name,
                        MarkerColor.Red, TooltipMode.Hover, TooltipStyle.Plain));
                }
            }

            return result;
        }

        static GeoImportResult LoadGpx(string path)
        {
            var result = new GeoImportResult();
            XDocument gpx = LoadXml(path);
            XNamespace ns = gpx.Root.GetDefaultNamespace();

            List<GeoPoint> points = gpx.Descendants(ns + "trkpt")
                .Select(p => Point((string)p.Attribute("lat"), (string)p.Attribute("lon")))
                .ToList();

            result.Data.Lines.Add(new MapLine(points));
            result.DistanceText = FormatDistance(points);
            return result;
        }

        static GeoImportResult LoadGeoJson(string path)
        {
            CheckSize(path);
            var result = new GeoImportResult();
            JObject geoJson = JObject.Parse(File.ReadAllText(path));

            if (!(geoJson["features"] is JArray features))
                return result;

            foreach (JToken feature in features)
            {
                if (!(feature["geometry"] is JObject geometry))
                    continue;

                JToken coordinates = geometry["coordinates"];

                switch ((string)geometry["type"])
                {
                    case "Point":
                        result.Data.Markers.Add(new MapMarker(ToPoint(coordinates), string.Empty,
                            MarkerColor.Red, TooltipMode.Hover, TooltipStyle.Plain));
                        result.DistanceText = string.Empty;
                        break;

                    case "LineString":
                        List<GeoPoint> line = ToPoints(coordinates);
                        result.Data.Lines.Add(new MapLine(line, width: 2));
                        result.DistanceText = FormatDistance(line);
                        break;

                    case "Polygon":
                        result.Data.Areas.Add(new MapArea(ToPoints(coordinates[0]), "#e00000"));
                        result.DistanceText = string.Empty;
                        break;

                    case "MultiPolygon":
                        foreach (JToken polygon in (JArray)coordinates)
                            result.Data.Areas.Add(new MapArea(ToPoints(polygon[0]), "#0000e0"));
                        result.DistanceText = string.Empty;
                        break;
                }
            }

            return result;
        }

        // GeoJSON order is [longitude, latitude].
        static GeoPoint ToPoint(JToken pair)
        {
            var point = new GeoPoint(pair[1].Value<double>(), pair[0].Value<double>());
            if (!point.IsValid)
                throw new FormatException("Invalid coordinates.");

            return point;
        }

        static List<GeoPoint> ToPoints(JToken array) => ((JArray)array).Select(ToPoint).ToList();

        // ------------------------------------------------------------ GPX export

        public static void WriteGpx(string routeFile, string outputFile)
        {
            List<GeoPoint> points = ReadRoute(routeFile);
            var settings = new XmlWriterSettings { Indent = true, Encoding = new UTF8Encoding(false) };

            using (XmlWriter writer = XmlWriter.Create(outputFile, settings))
            {
                writer.WriteStartDocument();
                writer.WriteStartElement("gpx", GpxNamespace);
                writer.WriteAttributeString("version", "1.1");
                writer.WriteAttributeString("creator", "Ostium Osint Browser GPX Generator");
                writer.WriteStartElement("trk", GpxNamespace);
                writer.WriteElementString("name", GpxNamespace, "Generated Track");
                writer.WriteStartElement("trkseg", GpxNamespace);

                foreach (GeoPoint point in points)
                {
                    writer.WriteStartElement("trkpt", GpxNamespace);
                    writer.WriteAttributeString("lat", point.Lat.ToString(CultureInfo.InvariantCulture));
                    writer.WriteAttributeString("lon", point.Lng.ToString(CultureInfo.InvariantCulture));
                    writer.WriteEndElement();
                }

                writer.WriteEndDocument();
            }
        }
    }
}
