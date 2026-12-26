using Microsoft.VisualBasic;
using Microsoft.Web.WebView2.Core;
using Ostium.MapView;
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Xml;

namespace Ostium
{
    public partial class Main_Frm
    {
        #region Maps_

        CoreWebView2Environment webViewEnvironment; // set by InitializeEnvironment
        MarkerColor Mkmarker = MarkerColor.Red;     // by default

        void Map_EventHandlers()
        {
            Map_Ctrl.PositionChanged += Map_Ctrl_PositionChanged;
            Map_Ctrl.ZoomChanged += Map_Ctrl_ZoomChanged;
            Map_Ctrl.PointClicked += Map_Ctrl_PointClicked;
            Map_Ctrl.PointDoubleClicked += Map_Ctrl_PointDoubleClicked;
            Map_Ctrl.LinkRequested += Map_Ctrl_LinkRequested;
            Map_Ctrl.PageError += (s, message) => senderror.ErrorLog("Error! Map page: ", message, "Main_Frm", AppStart);
        }

        async Task<bool> EnsureMapAsync()
        {
            // Never let the map create its own environment: it would ignore the Tor proxy settings.
            if (webViewEnvironment == null)
            {
                MessageBox.Show("The browser engine is not ready yet. Try again in a moment.", "Ostium Map",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return false;
            }

            try
            {
                await Map_Ctrl.InitializeAsync(
                    webViewEnvironment,
                    Path.Combine(Application.StartupPath, "MapView"),
                    $"OstiumOsintBrowser/{CurrentVersion} (+https://github.com/{RepoOwner}/{RepoName})");

                if (GmapProvider_Cbx.Items.Count == 0 ||
                    !GmapProvider_Cbx.Items.Cast<string>().SequenceEqual(Map_Ctrl.TileNames))
                {
                    GmapProvider_Cbx.Items.Clear();
                    GmapProvider_Cbx.Items.AddRange(Map_Ctrl.TileNames.Cast<object>().ToArray());
                    GmapProvider_Cbx.SelectedIndex = Map_Ctrl.TileIndex;
                }

                return true;
            }
            catch (Exception ex)
            {
                senderror.ErrorLog("Error! EnsureMapAsync: ", ex.ToString(), "Main_Frm", AppStart);
                MessageBox.Show("The map could not be started: " + ex.Message, "Ostium Map",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                return false;
            }
        }

        // address == null: opens the map at the current position, without any geocoder request.
        async Task OpenMaps(string address)
        {
            try
            {
                if (!await CheckInternetConnect())
                {
                    MessageBox.Show("It seems you are not connected to the Internet.", "No connect",
                        MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return;
                }

                VerifySizeZoom();

                if (!await EnsureMapAsync())
                    return;

                VerifMapOpn = "on";
                Map_Ctrl_PositionChanged(this, EventArgs.Empty); // fills the status bar

                if (address == null)
                {
                    Map_Ctrl.SetView(new GeoPoint(LatT, LonGt), MapZoom);
                    return;
                }

                if (!Map_Ctrl.SearchEnabled)
                {
                    MessageBox.Show("Keyword search is turned off.\n\nTo enable it, set \"geocoderUrl\" in " +
                        "MapView\\map-config.json after reading the provider's usage policy. For the public " +
                        "OpenStreetMap service:\nhttps://operations.osmfoundation.org/policies/nominatim/",
                        "Ostium Map", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return;
                }

                GeoPoint? found = await Map_Ctrl.FindPlaceAsync(address);

                if (found == null)
                {
                    MessageBox.Show("No result for this keyword.", "Ostium Map",
                        MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return;
                }

                LatT = found.Value.Lat;
                LonGt = found.Value.Lng;
                Map_Ctrl.SetView(found.Value, MapZoom);
            }
            catch (Exception ex)
            {
                senderror.ErrorLog("Error! OpenMaps: ", ex.ToString(), "Main_Frm", AppStart);
                MessageBox.Show(ex.Message, "Ostium Map", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        // ---------------------------------------------------------------- map events

        void Map_Ctrl_PositionChanged(object sender, EventArgs e)
        {
            LatTCurrent_Status.Text = Map_Ctrl.Position.Lat.ToString(CultureInfo.InvariantCulture);
            LonGtCurrent_Status.Text = Map_Ctrl.Position.Lng.ToString(CultureInfo.InvariantCulture);
        }

        void Map_Ctrl_ZoomChanged(object sender, EventArgs e)
        {
            ZoomValMap_Lbl.Text = Map_Ctrl.ZoomLevel.ToString(CultureInfo.InvariantCulture);
        }

        // Adds a route point while "Save route On" is active.
        void Map_Ctrl_PointClicked(object sender, GeoPointEventArgs e)
        {
            if (SaveRoute_Btn.Text != "Save route On")
                return;

            // Never append to an imported GPX / KML / GeoJSON file.
            if (LocatRoute != "route" || !IsRouteProject(MapRouteOpn))
            {
                MessageBox.Show("No route project selected! Select one or create one.");
                return;
            }

            try
            {
                string line = e.Point.ToString();
                File.AppendAllText(MapRouteOpn, line + Environment.NewLine);
                history.Push(line);

                PointRoute_Lst.Items.Clear();
                PointRoute_Lst.Items.AddRange(File.ReadAllLines(MapRouteOpn));
                LoadRouteFromFile(MapRouteOpn);
            }
            catch (Exception ex)
            {
                senderror.ErrorLog("Error! Map_Ctrl_PointClicked: ", ex.ToString(), "Main_Frm", AppStart);
            }
        }

        void Map_Ctrl_PointDoubleClicked(object sender, GeoPointEventArgs e)
        {
            VerifySizeZoom();
            Map_Ctrl.SetView(e.Point, MapZoom);
            Map_Ctrl.Add(new MapMarker(e.Point, "Here", Mkmarker,
                TxtMarker_Chk.Checked ? TooltipMode.Hover : TooltipMode.Always, TooltipStyle.Dark));
        }

        void Map_Ctrl_LinkRequested(object sender, string url)
        {
            GoBrowser(url, 0);
            CtrlTabBrowsx();
            Control_Tab.SelectedIndex = 0;
        }

        // ---------------------------------------------------------------- projects

        void NewProjectMap_Tls_Click(object sender, EventArgs e)
        {
            try
            {
                CreateProjectMap(true);
            }
            catch (Exception ex)
            {
                senderror.ErrorLog("Error! NewProject_Btn_Click: ", ex.ToString(), "Main_Frm", AppStart);
            }
        }

        // Asks for a project name. Returns the full path, or null if the user cancels.
        string AskNewFile(string directory, string extension, string prompt, string title)
        {
            while (true)
            {
                string name = Interaction.InputBox(prompt, title).Trim();

                if (name.Length == 0)
                    return null;

                // Also blocks path separators: the file stays in its directory.
                if (name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0)
                {
                    MessageBox.Show("The name contains invalid characters.");
                    continue;
                }

                string path = Path.Combine(directory, name + extension);

                if (!File.Exists(path) ||
                    MessageBox.Show("The file already exists, delete?", "Ostium",
                        MessageBoxButtons.YesNo, MessageBoxIcon.Question) == DialogResult.Yes)
                    return path;
            }
        }

        // Creates an empty location project. Returns false if the user cancels.
        bool CreateProjectMap(bool notify)
        {
            string path = AskNewFile(MapDir, ".xml", "Select Name Project.", "Project Name");

            if (path == null)
                return false;

            var settings = new XmlWriterSettings { Indent = true, Encoding = Encoding.UTF8 };

            using (XmlWriter writer = XmlWriter.Create(path, settings))
            {
                writer.WriteStartDocument(true);
                writer.WriteStartElement("Table");
                writer.WriteStartElement("Location");
                writer.WriteEndElement();
                writer.WriteEndDocument();
            }

            if (notify)
                MessageBox.Show("XML File created.");

            Map_Ctrl.Clear();
            ShowLocationPanel();
            MapXmlOpn = path;
            ProjectMapOpn_Status.Text = $"Project open: {Path.GetFileName(path)}";
            return true;
        }

        // Model 0: Name,Latitude,Longitude,Marker - model 1: Latitude,Longitude
        async void NewProjectMapList_Tls_ClickAsync(object sender, EventArgs e)
        {
            try
            {
                int model = (sender as ToolStripMenuItem)?.Name == NewProjectMapList_Tls.Name ? 0 : 1;

                if (!CreateProjectMap(false))
                    return;

                string fileopen = openfile.Fileselect(AppStart, "txt files (*.txt)|*.txt|All files (*.*)|*.*", 2);

                if (string.IsNullOrEmpty(fileopen) || !File.Exists(fileopen))
                    return;

                CreateNameAleat();
                string project = MapXmlOpn;
                string prefix = Una;

                // The file work runs in the background, messages stay on the UI thread.
                var report = await Task.Run(() => ImportPointList(fileopen, project, model, prefix));

                MessageBox.Show(report.Message, "Finished", MessageBoxButtons.OK,
                    report.HasErrors ? MessageBoxIcon.Warning : MessageBoxIcon.Information);
            }
            catch (Exception ex)
            {
                senderror.ErrorLog("Error! NewProjectMapList_Tls_ClickAsync: ", ex.ToString(), "Main_Frm", AppStart);
                MessageBox.Show($"Error: {ex.Message}", "Error", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        static (string Message, bool HasErrors) ImportPointList(string listFile, string projectFile, int model, string prefix)
        {
            XmlDocument doc = LoadProject(projectFile);

            if (!(doc.SelectSingleNode("/Table/Location") is XmlElement node))
                throw new InvalidDataException("Invalid XML structure: node '/Table/Location' not found.");

            int lineNumber = 0;
            int processed = 0;
            var errors = new List<string>();

            foreach (string line in File.ReadLines(listFile, Encoding.UTF8))
            {
                lineNumber++;

                if (string.IsNullOrWhiteSpace(line))
                    continue;

                string[] values = line.Trim().Split(',').Select(v => v.Trim()).ToArray();
                int required = model == 0 ? 4 : 2;

                if (values.Length < required)
                {
                    errors.Add($"Line {lineNumber}: {required} columns required");
                    continue;
                }

                string name = model == 0 ? values[0] : prefix + lineNumber;
                string lat = model == 0 ? values[1] : values[0];
                string lon = model == 0 ? values[2] : values[1];
                string marker = model == 0 ? values[3] : name;

                if (!GeoPoint.TryParse(lat, lon, out _))
                {
                    errors.Add($"Line {lineNumber}: invalid coordinates");
                    continue;
                }

                AppendPoint(doc, node, name, lat, lon, marker);
                processed++;
            }

            // Atomic replace: the project is never left half written.
            string temporary = projectFile + ".tmp";
            doc.Save(temporary);
            File.Replace(temporary, projectFile, null);

            string message = $"Processing complete.\n\nProcessed lines: {processed}\nTotal lines: {lineNumber}";

            if (errors.Count > 0)
            {
                message += $"\n\nErrors: {errors.Count}";
                if (errors.Count > 10)
                    message += "\n(Displaying the first 10)";
                message += "\n" + string.Join("\n", errors.Take(10));
            }

            return (message, errors.Count > 0);
        }

        static XmlDocument LoadProject(string path)
        {
            var doc = new XmlDocument { XmlResolver = null };

            using (XmlReader reader = XmlReader.Create(path, GeoFiles.SafeXmlSettings()))
                doc.Load(reader);

            return doc;
        }

        static void AppendPoint(XmlDocument doc, XmlElement parent, string name, string lat, string lon, string marker)
        {
            XmlElement element = doc.CreateElement("Point_Point");
            element.SetAttribute("latitude", lat);
            element.SetAttribute("longitude", lon);
            element.SetAttribute("textmarker", marker ?? string.Empty);
            element.InnerText = name ?? string.Empty;
            parent.AppendChild(element);
        }

        void NewRouteProject_Tls_Click(object sender, EventArgs e)
        {
            try
            {
                string path = AskNewFile(MapDir, ".txt", "Select Name Project.", "Project Name");

                if (path == null)
                    return;

                File.WriteAllText(path, string.Empty);

                Map_Ctrl.Clear();
                ShowRoutePanel();
                loadfiledir.LoadFileDirectory(MapDir, "txt", "lst", PointLoc_Lst);

                MapRouteOpn = path;
                history.Clear();
                PointRoute_Lst.Items.Clear();
                ProjectMapOpn_Status.Text = $"Project open: {Path.GetFileName(path)}";
            }
            catch (Exception ex)
            {
                senderror.ErrorLog("Error! NewRouteProject_Tls_Click: ", ex.ToString(), "Main_Frm", AppStart);
            }
        }

        void OpnDirMap_Tls_Click(object sender, EventArgs e)
        {
            if (Directory.Exists(MapDir))
                Process.Start(MapDir);
        }

        void EditXMLMap_Tls_Click(object sender, EventArgs e)
        {
            if (MapXmlOpn == string.Empty && MapRouteOpn == string.Empty)
            {
                MessageBox.Show("No project selected! Select one.");
                return;
            }

            if (LocatRoute == "locat")
                OpnFileOpt(MapXmlOpn);
            else
                OpnFileOpt(MapRouteOpn);
        }

        void ShowXMLMap_Tls_Click(object sender, EventArgs e)
        {
            try
            {
                if (MapXmlOpn == string.Empty && MapRouteOpn == string.Empty)
                {
                    MessageBox.Show("No project selected! Select one.");
                    return;
                }

                if (string.Equals(Path.GetExtension(MapRouteOpn), ".kml", StringComparison.OrdinalIgnoreCase))
                    return;

                string file = LocatRoute == "locat" ? MapXmlOpn : MapRouteOpn;

                if (File.Exists(file))
                {
                    WBrowse.Source = new Uri(file);
                    CtrlTabBrowsx();
                    Control_Tab.SelectedIndex = 0;
                }
            }
            catch (Exception ex)
            {
                senderror.ErrorLog("Error! ShowXMLMap_Tls_Click: ", ex.ToString(), "Main_Frm", AppStart);
            }
        }

        static bool IsRouteProject(string path) =>
            !string.IsNullOrEmpty(path) &&
            string.Equals(Path.GetExtension(path), ".txt", StringComparison.OrdinalIgnoreCase);

        void ExportGPX_Tls_Click(object sender, EventArgs e)
        {
            try
            {
                if (!IsRouteProject(MapRouteOpn))
                    return;

                string dirselect = selectdir.Dirselect();
                if (string.IsNullOrEmpty(dirselect))
                    return;

                string outputFile = Path.Combine(dirselect, Path.GetFileNameWithoutExtension(MapRouteOpn) + ".gpx");

                if (File.Exists(outputFile) &&
                    MessageBox.Show("The file already exists, delete?", "Ostium",
                        MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
                    return;

                GeoFiles.WriteGpx(MapRouteOpn, outputFile);
                MessageBox.Show("GPX file created successfully.");
            }
            catch (Exception ex)
            {
                senderror.ErrorLog("Error! ExportGPX_Tls_Click: ", ex.ToString(), "Main_Frm", AppStart);
                MessageBox.Show("GPX export failed: " + ex.Message);
            }
        }

        void DelProjectMap_Tls_Click(object sender, EventArgs e)
        {
            try
            {
                if ((MapXmlOpn == string.Empty && MapRouteOpn == string.Empty) || PointLoc_Lst.SelectedIndex == -1)
                {
                    MessageBox.Show("No project selected! Select one.");
                    return;
                }

                var result = MessageBox.Show($"Do you want to delete the project? {PointLoc_Lst.SelectedItem}",
                    "Delete Project", MessageBoxButtons.YesNo, MessageBoxIcon.Question);

                if (result != DialogResult.Yes)
                    return;

                string directory = LocatRoute == "routegpx" ? MapDirGpx : MapDir;
                string file = Path.Combine(directory, PointLoc_Lst.SelectedItem.ToString());

                if (File.Exists(file))
                    File.Delete(file);

                if (LocatRoute == "locat")
                    loadfiledir.LoadFileDirectory(MapDir, "xml", "lst", PointLoc_Lst);
                else if (LocatRoute == "route")
                    loadfiledir.LoadFileDirectory(MapDir, "txt", "lst", PointLoc_Lst);
                else if (LocatRoute == "routegpx")
                    loadfiledir.LoadFileDirectory(MapDirGpx, "*.*", "lst", PointLoc_Lst);

                ProjectMapOpn_Status.Text = string.Empty;
                Map_Ctrl.Clear();
            }
            catch (Exception ex)
            {
                senderror.ErrorLog("Error! DeleteProjectMap_Btn_Click: ", ex.ToString(), "Main_Frm", AppStart);
            }
        }

        // ---------------------------------------------------------------- side panel

        void ShowLocationPanel()
        {
            UndoRoutePoint_Btn.Visible = false;
            MapRouteOpn = string.Empty;
            LocatRoute = "locat";
            Map_Cmd_Pnl.Visible = true;
            LocatRoute_Lbl.Text = "Location Points";
            TxtMarker_Lbl.Text = "Text Marker";
            TextMarker_Txt.Text = string.Empty;
            TxtMarker_Chk.Enabled = true;
            AddNewLoc_Btn.Visible = true;
            SaveGPX_Btn.Visible = false;
            SaveRoute_Btn.Visible = false;
            SaveRoute_Btn.Text = "Save route Off";
            SaveRoute_Btn.ForeColor = Color.White;
            PointRoute_Lst.Visible = false;

            loadfiledir.LoadFileDirectory(MapDir, "xml", "lst", PointLoc_Lst);
        }

        void ShowRoutePanel()
        {
            UndoRoutePoint_Btn.Visible = true;
            LocatRoute = "route";
            Map_Cmd_Pnl.Visible = true;
            LocatRoute_Lbl.Text = "Routes";
            TxtMarker_Lbl.Text = "Distance (Km)";
            TxtMarker_Chk.Enabled = false;
            AddNewLoc_Btn.Visible = false;
            SaveRoute_Btn.Visible = true;
            SaveGPX_Btn.Visible = false;
            PointRoute_Lst.Visible = true;
        }

        void OpnListLocation_Tls_Click(object sender, EventArgs e)
        {
            if (!Map_Cmd_Pnl.Visible || LocatRoute != "locat")
            {
                ShowLocationPanel();
            }
            else
            {
                UndoRoutePoint_Btn.Visible = false;
                Map_Cmd_Pnl.Visible = false;
            }
        }

        void OpnListRoute_Tls_Click(object sender, EventArgs e)
        {
            if (!Map_Cmd_Pnl.Visible || LocatRoute != "route")
            {
                ShowRoutePanel();
                loadfiledir.LoadFileDirectory(MapDir, "txt", "lst", PointLoc_Lst);
            }
            else
            {
                UndoRoutePoint_Btn.Visible = false;
                Map_Cmd_Pnl.Visible = false;
            }
        }

        void OpnListRouteGpx_Tls_Click(object sender, EventArgs e)
        {
            if (!Map_Cmd_Pnl.Visible || LocatRoute != "routegpx")
            {
                KmlGpxOpn = "off";
                SaveGPX_Btn.Visible = false;
                RouteListGPX();
            }
            else
            {
                UndoRoutePoint_Btn.Visible = false;
                Map_Cmd_Pnl.Visible = false;
            }
        }

        void RouteListGPX()
        {
            if (!Directory.Exists(MapDirGpx))
                Directory.CreateDirectory(MapDirGpx);

            UndoRoutePoint_Btn.Visible = false;
            LocatRoute = "routegpx";
            Map_Cmd_Pnl.Visible = true;
            LocatRoute_Lbl.Text = "Routes";
            TxtMarker_Lbl.Text = "Distance (Km)";
            TxtMarker_Chk.Enabled = false;
            AddNewLoc_Btn.Visible = false;
            SaveRoute_Btn.Visible = false;
            SaveRoute_Btn.Text = "Save route Off";

            if (KmlGpxOpn == "on")
                SaveGPX_Btn.Visible = true;

            PointRoute_Lst.Visible = false;

            loadfiledir.LoadFileDirectory(MapDirGpx, "*", "lst", PointLoc_Lst);
        }

        // Reads a KML / GPX / GeoJSON file and draws it.
        bool ImportMapFile(string path)
        {
            try
            {
                GeoImportResult result = GeoFiles.Load(path);
                Map_Ctrl.Add(result.Data, fit: true);

                if (result.DistanceText != null)
                    TextMarker_Txt.Text = result.DistanceText;

                return true;
            }
            catch (FormatException)
            {
                MessageBox.Show("Format exception!");
            }
            catch (Exception ex)
            {
                senderror.ErrorLog("Error! ImportMapFile: ", ex.ToString(), "Main_Frm", AppStart);
                MessageBox.Show("The file could not be read: " + ex.Message);
            }

            return false;
        }

        void OpnGPXRoute_Tls_Click(object sender, EventArgs e)
        {
            try
            {
                string fileopen = openfile.Fileselect(AppStart,
                    "kml gpx files (*.gpx;*.kml;*.geojson;*.json)|*.gpx;*.kml;*.geojson;*.json", 2);

                if (string.IsNullOrEmpty(fileopen))
                    return;

                Map_Ctrl.Clear();

                if (!ImportMapFile(fileopen))
                    return;

                KmlGpxOpn = "on";
                SaveRoute_Btn.ForeColor = Color.White;
                MapRouteOpn = fileopen;
                RouteListGPX();

                ProjectMapOpn_Status.Text = $"File open: {Path.GetFileName(fileopen)}";
            }
            catch (Exception ex)
            {
                senderror.ErrorLog("Error! OpnGPXRoute_Tls_Click: ", ex.ToString(), "Main_Frm", AppStart);
            }
        }

        // ---------------------------------------------------------------- tools

        void CrossCenter_Tls_Click(object sender, EventArgs e)
        {
            Map_Ctrl.ShowCenter = !Map_Ctrl.ShowCenter;
        }

        async void ScreenShotGmap_Tls_Click(object sender, EventArgs e)
        {
            CreateNameAleat();

            try
            {
                // Captured before the dialog; the OpenStreetMap attribution stays on the picture.
                byte[] png = await Map_Ctrl.CapturePngAsync();

                if (png == null)
                    return;

                using (SaveFileDialog dialog = new SaveFileDialog())
                {
                    dialog.Filter = "PNG (*.png)|*.png";
                    dialog.FileName = Una + "_Ostium_image";

                    if (dialog.ShowDialog() != DialogResult.OK)
                        return;

                    string fileName = dialog.FileName;

                    if (!fileName.EndsWith(".png", StringComparison.OrdinalIgnoreCase))
                        fileName += ".png";

                    File.WriteAllBytes(fileName, png);
                    MessageBox.Show("The picture has been saved:" + fileName, "Ostium Map",
                        MessageBoxButtons.OK, MessageBoxIcon.Asterisk);
                }
            }
            catch (Exception ex)
            {
                senderror.ErrorLog("Error! ScreenShotGmap_Click: ", ex.ToString(), "Main_Frm", AppStart);
            }
        }

        // The buttons below only open the public websites / Google Earth with the coordinates.
        void OpenCoordinatesInBrowser(int urlIndex, string suffix, string caller)
        {
            try
            {
                GoBrowser(lstUrlDfltCnf[urlIndex].ToString() + suffix, 0);
                CtrlTabBrowsx();
                Control_Tab.SelectedIndex = 0;
            }
            catch (ArgumentOutOfRangeException)
            {
                MessageBox.Show("The url_dflt_cnf.ost file is corrupted! Go to Ostium GitHub page to download this " +
                    "missing file or reinstall Ostium.", "File missing", MessageBoxButtons.OK, MessageBoxIcon.Exclamation);
            }
            catch (ArgumentException ex)
            {
                senderror.ErrorLog($"Error! {caller}: ", ex.ToString(), "Main_Frm", AppStart);
            }
        }

        void OpnBingMap_Tls_Click(object sender, EventArgs e)
        {
            OpenCoordinatesInBrowser(9, LatTCurrent_Status.Text + "~" + LonGtCurrent_Status.Text, "OpnBingMap_Tls_Click");
        }

        void OpnGoogleMaps_Tls_Click(object sender, EventArgs e)
        {
            OpenCoordinatesInBrowser(7, LatTCurrent_Status.Text + "%2C" + LonGtCurrent_Status.Text, "OpnGoogleMaps_Tls_Click");
        }

        void OpnGoogleStreet_Tls_Click(object sender, EventArgs e)
        {
            OpenCoordinatesInBrowser(8, LatTCurrent_Status.Text + "%2C" + LonGtCurrent_Status.Text, "OpnGoogleStreet_Tls_Click");
        }

        void OpenGoogleEarthWeb_Tls_Click(object sender, EventArgs e)
        {
            OpenCoordinatesInBrowser(10, LatTCurrent_Status.Text + "," + LonGtCurrent_Status.Text +
                ",1000a,1338447.30427846d,35y,0h,0t,0r", "OpenGoogleEarthWeb_Tls_Click");
        }

        void OpenGoogleEarth_Tls_Click(object sender, EventArgs e)
        {
            try
            {
                if (torMode)
                {
                    MessageBox.Show("Google Earth connects outside Tor. It is disabled in Tor mode.", "Ostium Map",
                        MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return;
                }

                CreateNameAleat();
                string file = Path.Combine(MapDir, "temp.kml");

                using (StreamWriter addtxt = new StreamWriter(file))
                {
                    addtxt.WriteLine("<?xml version=\"1.0\" encoding=\"UTF-8\"?>");
                    addtxt.WriteLine("<kml xmlns=\"http://www.opengis.net/kml/2.2\" xmlns:gx=\"http://www.google.com/kml/ext/2.2\" xmlns:kml=\"http://www.opengis.net/kml/2.2\" xmlns:atom=\"http://www.w3.org/2005/Atom\">");
                    addtxt.WriteLine("<Document>");
                    addtxt.WriteLine("	<Placemark>");
                    addtxt.WriteLine("		<name>Ostium location " + Una + "</name>");
                    addtxt.WriteLine("		<LookAt>");
                    addtxt.WriteLine("			<longitude>" + LonGtCurrent_Status.Text + "</longitude>");
                    addtxt.WriteLine("			<latitude>" + LatTCurrent_Status.Text + "</latitude>");
                    addtxt.WriteLine("			<altitude>0</altitude>");
                    addtxt.WriteLine("			<heading>-1.99957389508707</heading>");
                    addtxt.WriteLine("			<range>8314.559936586644</range>");
                    addtxt.WriteLine("			<gx:altitudeMode>relativeToSeaFloor</gx:altitudeMode>");
                    addtxt.WriteLine("		</LookAt>");
                    addtxt.WriteLine("	</Placemark>");
                    addtxt.WriteLine("</Document>");
                    addtxt.WriteLine("</kml>");
                }

                Process.Start(file);
            }
            catch (Exception ex)
            {
                senderror.ErrorLog("Error! OpenGoogleEarth_Btn_Click: ", ex.ToString(), "Main_Frm", AppStart);
            }
        }

        void CopyGeoMap_Tls_Click(object sender, EventArgs e)
        {
            Clipboard.SetData(DataFormats.Text, LatTCurrent_Status.Text + " " + LonGtCurrent_Status.Text);
            Console.Beep(1000, 400);
        }

        void NegativeModeMap_Tls_Click(object sender, EventArgs e)
        {
            Map_Ctrl.NegativeMode = !Map_Ctrl.NegativeMode;
        }

        void ClearMap_Tls_Click(object sender, EventArgs e)
        {
            Map_Ctrl.Clear();
        }

        void GoLatLong_Tls_Click(object sender, EventArgs e)
        {
            try
            {
                string order = OrderLL_txt.Text.Trim();

                if (order != "lalo" && order != "lola")
                {
                    MessageBox.Show("Select the correct order for Latitude and Longitude! lalo or lola.");
                    return;
                }

                char[] blanks = { ' ', '\t', ';' };
                string[] words = LatLon_Txt.Text.Split(blanks, StringSplitOptions.RemoveEmptyEntries);

                if (words.Length == 1)
                    words = words[0].Split(',');

                GeoPoint point = default(GeoPoint);
                bool valid = words.Length >= 2 && GeoPoint.TryParse(
                    words[order == "lalo" ? 0 : 1].Trim(','),
                    words[order == "lalo" ? 1 : 0].Trim(','),
                    out point);

                if (!valid)
                {
                    LatLon_Txt.BackColor = Color.Red;
                    MessageBox.Show("False coordinates!");
                    LatLon_Txt.BackColor = Color.FromArgb(28, 28, 28);
                    return;
                }

                LatT = point.Lat;
                LonGt = point.Lng;
                Map_Ctrl.SetView(point);
            }
            catch (Exception ex)
            {
                senderror.ErrorLog("Error! GoLatLong_Btn_Click: ", ex.ToString(), "Main_Frm", AppStart);
            }
        }

        async void GoWord_Tls_Click(object sender, EventArgs e)
        {
            // "Address" is the placeholder of the box: never send it to the geocoder.
            if (string.IsNullOrWhiteSpace(KeywordMap_Txt.Text) || KeywordMap_Txt.Text == "Address")
            {
                KeywordMap_Txt.BackColor = Color.Red;
                MessageBox.Show("Insert keyword!");
                KeywordMap_Txt.BackColor = Color.FromArgb(28, 28, 28);
                return;
            }

            await OpenMaps(KeywordMap_Txt.Text.Trim());
        }

        void GmapProvider_Cbx_SelectedIndexChanged(object sender, EventArgs e)
        {
            Map_Ctrl.TileIndex = GmapProvider_Cbx.SelectedIndex;
            Map_Ctrl.Focus();
        }

        // ---------------------------------------------------------------- points and routes

        void AddNewLoc_Btn_Click(object sender, EventArgs e)
        {
            try
            {
                if (MapXmlOpn == string.Empty)
                {
                    MessageBox.Show("No project selected! Select one or create one.");
                    return;
                }

                CreateNameAleat();
                LocationName_Txt.Text = "Pts_" + Una;

                string lat = LatTCurrent_Status.Text;
                string lon = LonGtCurrent_Status.Text;

                if (!GeoPoint.TryParse(lat, lon, out _))
                    return;

                XmlDocument doc = LoadProject(MapXmlOpn);

                if (doc.SelectSingleNode("/Table/Location") is XmlElement node)
                    AppendPoint(doc, node, LocationName_Txt.Text, lat, lon, TextMarker_Txt.Text);

                doc.Save(MapXmlOpn);
                OpnLocationPoints();
                Console.Beep(1000, 400);
            }
            catch (Exception ex)
            {
                senderror.ErrorLog("Error! AddNewLoc_Btn_Click: ", ex.ToString(), "Main_Frm", AppStart);
            }
        }

        void OpnLocationPoints()
        {
            try
            {
                var project = new MapData();
                GeoPoint? last = null;
                TooltipMode mode = TxtMarker_Chk.Checked ? TooltipMode.Hover : TooltipMode.Always;

                using (XmlReader reader = XmlReader.Create(MapXmlOpn, GeoFiles.SafeXmlSettings()))
                {
                    while (reader.Read())
                    {
                        if (reader.NodeType != XmlNodeType.Element || reader.Name != "Point_Point")
                            continue;

                        if (!GeoPoint.TryParse(reader.GetAttribute("latitude"), reader.GetAttribute("longitude"),
                            out GeoPoint point))
                            continue;

                        string text = reader.GetAttribute("textmarker");
                        project.Markers.Add(new MapMarker(point, string.IsNullOrEmpty(text) ? "Here" : text,
                            Mkmarker, mode, TooltipStyle.Yellow));
                        last = point;
                    }
                }

                // One single message to the page, whatever the number of points.
                Map_Ctrl.SetProject(project);

                if (last != null)
                {
                    LatT = last.Value.Lat;
                    LonGt = last.Value.Lng;
                    VerifySizeZoom();
                    Map_Ctrl.SetView(last.Value, MapZoom);
                }
            }
            catch (Exception ex)
            {
                senderror.ErrorLog("Error! OpnLocationPoints: ", ex.ToString(), "Main_Frm", AppStart);
            }
        }

        void LoadRouteFromFile(string filePath)
        {
            try
            {
                List<GeoPoint> points = GeoFiles.ReadRoute(filePath);
                var project = new MapData();
                project.Lines.Add(new MapLine(points));
                Map_Ctrl.SetProject(project);

                if (points.Count > 0)
                {
                    GeoPoint last = points[points.Count - 1];
                    LatT = last.Lat;
                    LonGt = last.Lng;
                    Map_Ctrl.SetView(last);
                }

                TextMarker_Txt.Text = GeoFiles.FormatDistance(points);
            }
            catch (FormatException)
            {
                MessageBox.Show("Format exception!");
            }
            catch (Exception ex)
            {
                senderror.ErrorLog("Error! LoadRouteFromFile: ", ex.ToString(), "Main_Frm", AppStart);
            }
        }

        void SaveRoute_Btn_Click(object sender, EventArgs e)
        {
            bool turnOn = SaveRoute_Btn.Text == "Save route Off";

            SaveRoute_Btn.Text = turnOn ? "Save route On" : "Save route Off";
            SaveRoute_Btn.ForeColor = turnOn ? Color.Red : Color.White;
        }

        void SaveGPX_Btn_Click(object sender, EventArgs e)
        {
            try
            {
                if (!File.Exists(MapRouteOpn))
                    return;

                if (!Directory.Exists(MapDirGpx))
                    Directory.CreateDirectory(MapDirGpx);

                string path = AskNewFile(MapDirGpx, Path.GetExtension(MapRouteOpn), "Select Name File.", "File Name");

                if (path == null)
                    return;

                // Copying a file onto itself would fail.
                if (!string.Equals(Path.GetFullPath(path), Path.GetFullPath(MapRouteOpn), StringComparison.OrdinalIgnoreCase))
                    File.Copy(MapRouteOpn, path, true);

                SaveRoute_Btn.Visible = false;
                SaveGPX_Btn.Visible = false;
                AddNewLoc_Btn.Visible = false;
                LocatRoute = "routegpx";

                loadfiledir.LoadFileDirectory(MapDirGpx, "*.*", "lst", PointLoc_Lst);
            }
            catch (Exception ex)
            {
                senderror.ErrorLog("Error! SaveGPX_Btn_Click: ", ex.ToString(), "Main_Frm", AppStart);
                MessageBox.Show("The file could not be saved: " + ex.Message);
            }
        }

        void PointLoc_Lst_SelectedIndexChanged(object sender, EventArgs e)
        {
            if (PointLoc_Lst.SelectedIndex == -1)
                return;

            try
            {
                Map_Ctrl.Clear();

                string msg = "The project no longer exists! It will be removed from the list.";
                string selected = PointLoc_Lst.SelectedItem.ToString();

                if (LocatRoute == "locat")
                {
                    Mkmarker = MarkerColor.Blue;
                    MapXmlOpn = MapDir + selected;

                    if (!File.Exists(MapXmlOpn))
                    {
                        MessageBox.Show(msg);
                        loadfiledir.LoadFileDirectory(MapDir, "xml", "lst", PointLoc_Lst);
                    }
                    else
                    {
                        AddNewLoc_Btn.Visible = true;
                        SaveRoute_Btn.Visible = false;
                        SaveGPX_Btn.Visible = false;
                        OpnLocationPoints();
                    }
                }
                else if (LocatRoute == "route")
                {
                    MapRouteOpn = MapDir + selected;

                    if (!File.Exists(MapRouteOpn))
                    {
                        MessageBox.Show(msg);
                        loadfiledir.LoadFileDirectory(MapDir, "txt", "lst", PointLoc_Lst);
                    }
                    else
                    {
                        KmlGpxOpn = "off";
                        SaveRoute_Btn.Visible = true;
                        SaveGPX_Btn.Visible = false;
                        AddNewLoc_Btn.Visible = false;

                        history.Clear();
                        PointRoute_Lst.Items.Clear();
                        PointRoute_Lst.Items.AddRange(File.ReadAllLines(MapRouteOpn));
                        LoadRouteFromFile(MapRouteOpn);
                    }
                }
                else if (LocatRoute == "routegpx")
                {
                    MapRouteOpn = MapDirGpx + selected;

                    if (!File.Exists(MapRouteOpn))
                    {
                        MessageBox.Show(msg);
                        loadfiledir.LoadFileDirectory(MapDirGpx, "*.*", "lst", PointLoc_Lst);
                    }
                    else
                    {
                        KmlGpxOpn = "off";
                        SaveRoute_Btn.Visible = false;
                        SaveGPX_Btn.Visible = false;
                        AddNewLoc_Btn.Visible = false;
                        ImportMapFile(MapRouteOpn);
                    }
                }

                ProjectMapOpn_Status.Text = $"Project open: {selected}";
            }
            catch (Exception ex)
            {
                senderror.ErrorLog("Error! PointLoc_Lst_SelectedIndexChanged: ", ex.ToString(), "Main_Frm", AppStart);
            }
        }

        void PointRoute_Lst_SelectedIndexChanged(object sender, EventArgs e)
        {
            string[] words = PointRoute_Lst.SelectedItem?.ToString().Split(',');

            if (words == null || words.Length < 2 || !GeoPoint.TryParse(words[0], words[1], out GeoPoint point))
                return;

            LatT = point.Lat;
            LonGt = point.Lng;
            Map_Ctrl.SetView(point);
        }

        void VerifySizeZoom()
        {
            if (!int.TryParse(ZoomValMap_Lbl.Text, out MapZoom) || MapZoom < 1 || MapZoom > 20)
            {
                MapZoom = MapZoom > 20 ? 20 : 1;
                ZoomValMap_Lbl.Text = MapZoom.ToString(CultureInfo.InvariantCulture);
                MessageBox.Show("Zoom cannot be less than 1 and should not exceed 20! Necessary changes have been applied.");
            }
        }

        void EgHelp_Tls_Click(object sender, EventArgs e)
        {
            Open_Doc_Frm(Path.Combine(FileDir, "map_points.txt"));
        }

        void UndoRoutePoint_Btn_Click(object sender, EventArgs e)
        {
            if (history.Count == 0 || !IsRouteProject(MapRouteOpn))
                return;

            try
            {
                PointRoute_Lst.Items.Remove(history.Pop());

                File.WriteAllLines(MapRouteOpn, PointRoute_Lst.Items
                    .Cast<object>()
                    .Select(item => item?.ToString())
                    .Where(item => !string.IsNullOrEmpty(item))
                    .ToArray());

                PointRoute_Lst.Items.Clear();
                PointRoute_Lst.Items.AddRange(File.ReadAllLines(MapRouteOpn));

                Map_Ctrl.Clear();
                LoadRouteFromFile(MapRouteOpn);
            }
            catch (Exception ex)
            {
                senderror.ErrorLog("Error! UndoRoutePoint_Btn_Click: ", ex.ToString(), "Main_Frm", AppStart);
            }
        }

        #endregion
    }
}
