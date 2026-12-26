using Microsoft.Web.WebView2.Core;
using Ostium.ModernUI;
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Ostium
{
    public partial class Webview_Frm : Form
    {
        #region Var_
        string userDataFolder;
        readonly string AppStart = Application.StartupPath + @"\";
        readonly List<string> lstUrlDfltCnf = new List<string>();

        FloodHeader HeaderFlood;
        #endregion

        public Webview_Frm()
        {
            InitializeComponent();
            ModernTheme.Apply(this);

            WBrowsew_EventHandlers(WBrowsew);

            URLbrowse_Cbx.KeyPress += new KeyPressEventHandler(OnKey_URLbrowse);
        }

        void Webview_Frm_Load(object sender, EventArgs e)
        {
            if (File.Exists(Path.Combine(AppStart, ".tor"))) { Close(); return; }

            userDataFolder = @Class_Var.USER_DATA_FOLDER;

            InitializeEnvironment();
            ///
            /// Loading default configuration URLs into a List
            /// 
            if (File.Exists(Path.Combine(AppStart, "url_dflt_cnf.ost")))
                lstUrlDfltCnf.AddRange(File.ReadAllLines(Path.Combine(AppStart, "url_dflt_cnf.ost")));
        }

        #region Browser_Event Handler
        async void InitializeEnvironment()
        {
            var env = await CoreWebView2Environment.CreateAsync(browserExecutableFolder: null, userDataFolder: userDataFolder);
            await WBrowsew.EnsureCoreWebView2Async(env);

            await WBrowsew.EnsureCoreWebView2Async(env);

            switch (@Class_Var.TRACKING)
            {
                case "None":
                    WBrowsew.CoreWebView2.Profile.PreferredTrackingPreventionLevel = CoreWebView2TrackingPreventionLevel.None;
                    TrackingLevel_Lbl.Text = "Tracking Prevention: NONE";
                    TrackingLevel_Lbl.ForeColor = Color.Lime;
                    break;
                case "Basic":
                    WBrowsew.CoreWebView2.Profile.PreferredTrackingPreventionLevel = CoreWebView2TrackingPreventionLevel.Basic;
                    TrackingLevel_Lbl.Text = "Tracking Prevention: BASIC";
                    TrackingLevel_Lbl.ForeColor = Color.Yellow;
                    break;
                case "Balanced":
                    WBrowsew.CoreWebView2.Profile.PreferredTrackingPreventionLevel = CoreWebView2TrackingPreventionLevel.Balanced;
                    TrackingLevel_Lbl.Text = "Tracking Prevention: BALANCED";
                    TrackingLevel_Lbl.ForeColor = Color.Orange;
                    break;
                case "Strict":
                    WBrowsew.CoreWebView2.Profile.PreferredTrackingPreventionLevel = CoreWebView2TrackingPreventionLevel.Strict;
                    TrackingLevel_Lbl.Text = "Tracking Prevention: STRICT";
                    TrackingLevel_Lbl.ForeColor = Color.Red;
                    break;
                default:
                    WBrowsew.CoreWebView2.Profile.PreferredTrackingPreventionLevel = CoreWebView2TrackingPreventionLevel.None;
                    TrackingLevel_Lbl.Text = "Tracking Prevention: NONE";
                    TrackingLevel_Lbl.ForeColor = Color.Lime;
                    break;
            }

            WBrowsew.Source = new Uri(@Class_Var.URL_WEBVIEW);
        }

        void WBrowsew_ContextMenuRequested(object sender, CoreWebView2ContextMenuRequestedEventArgs args)
        {
            IList<CoreWebView2ContextMenuItem> menuList = args.MenuItems;

            CoreWebView2ContextMenuItem newItem0 = WBrowsew.CoreWebView2.Environment.CreateContextMenuItem("Search on WayBackMachine", null, CoreWebView2ContextMenuItemKind.Command);
            newItem0.CustomItemSelected += delegate (object send, object ex)
            {
                string pageUri = args.ContextMenuTarget.PageUri; ;

                SynchronizationContext.Current.Post((_) =>
                {
                    GoBrowser("http://web.archive.org/web/*/" + pageUri);
                }, null);
            };

            CoreWebView2ContextMenuItem newItem1 = WBrowsew.CoreWebView2.Environment.CreateContextMenuItem("Youtube embed", null, CoreWebView2ContextMenuItemKind.Command);
            newItem1.CustomItemSelected += delegate (object send, object ex)
            {
                SynchronizationContext.Current.Post((_) =>
                {
                    string currentUrl = WBrowsew.Source.ToString();

                    if (currentUrl.Contains("youtube.com/watch?v="))
                    {
                        int vIndex = currentUrl.IndexOf("v=") + 2;
                        string videoId = currentUrl.Substring(vIndex, 11);

                        string encodedUrl = Uri.EscapeDataString(currentUrl);
                        string customUrl = $"https://icaza.github.io/?v={videoId}&url={encodedUrl}";

                        GoBrowser(customUrl);
                    }
                    else
                    {
                        MessageBox.Show("You are not on Youtube!");
                    }
                }, null);
            };

            menuList.Insert(menuList.Count, newItem0);
            menuList.Insert(menuList.Count, newItem1);
        }

        void WBrowsew_UpdtTitleEvent(string message)
        {
            string currentDocumentTitle = WBrowsew?.CoreWebView2?.DocumentTitle ?? "Uninitialized";
            Text = currentDocumentTitle + " [" + message + "]";
        }

        async void WBrowsew_NavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            if (@Class_Var.FLOOD_HEADER == 1)
            {
                HeaderFlood = new FloodHeader(WBrowsew.CoreWebView2);
                await HeaderFlood.FloodHeaderAsync();

                await WBrowsew.EnsureCoreWebView2Async();
            }

            WBrowsew_UpdtTitleEvent("Navigation Starting");
        }
        ///
        /// <summary>
        /// Save cookies
        /// </summary>
        /// <param name="GetCookie">Save all cookies in the cookie.txt file at the root if SaveCookies_Chk checked = True</param>
        /// 
        async void WBrowsew_NavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            if (Class_Var.COOKIES_SAVE == 1)
                await GetCookie(WBrowsew.Source.AbsoluteUri);

            WBrowsew_UpdtTitleEvent("Navigation Completed");
        }

        void WBrowsew_SourceChanged(object sender, CoreWebView2SourceChangedEventArgs e)
        {
            URLtxt_txt.Text = WBrowsew.Source.AbsoluteUri;
            WBrowsew_UpdtTitleEvent("Source Changed");
        }

        void WBrowsew_HistoryChanged(object sender, object e)
        {
            Back_Btn.Enabled = WBrowsew.CoreWebView2.CanGoBack;
            Forward_Btn.Enabled = WBrowsew.CoreWebView2.CanGoForward;
            WBrowsew_UpdtTitleEvent("History Changed");
        }

        void WBrowsew_DocumentTitleChanged(object sender, object e)
        {
            Text = WBrowsew.CoreWebView2.DocumentTitle;
            WBrowsew_UpdtTitleEvent("DocumentTitleChanged");
        }

        void WBrowsew_InitializationCompleted(object sender, CoreWebView2InitializationCompletedEventArgs e)
        {
            if (!e.IsSuccess)
            {
                MessageBox.Show($"WBrowse creation failed with exception = {e.InitializationException}");
                WBrowsew_UpdtTitleEvent("Initialization Completed failed");
                return;
            }

            WBrowsew.CoreWebView2.HistoryChanged += WBrowsew_HistoryChanged;
            WBrowsew.CoreWebView2.DocumentTitleChanged += WBrowsew_DocumentTitleChanged;
            WBrowsew.CoreWebView2.ContextMenuRequested += WBrowsew_ContextMenuRequested;

            WBrowsew.CoreWebView2.Settings.AreHostObjectsAllowed = false;
            WBrowsew.CoreWebView2.Settings.IsWebMessageEnabled = false;
            WBrowsew.CoreWebView2.Settings.IsScriptEnabled = true;
            WBrowsew.CoreWebView2.Settings.AreDefaultContextMenusEnabled = true;

            WBrowsew_UpdtTitleEvent("Initialization Completed succeeded");
        }

        void WBrowsew_EventHandlers(Microsoft.Web.WebView2.WinForms.WebView2 control)
        {
            control.CoreWebView2InitializationCompleted += WBrowsew_InitializationCompleted;
            control.NavigationStarting += WBrowsew_NavigationStarting;
            control.NavigationCompleted += WBrowsew_NavigationCompleted;
            control.SourceChanged += WBrowsew_SourceChanged;
        }
        #endregion

        #region Control_Browser
        void Go_Btn_Click(object sender, EventArgs e)
        {
            GoBrowser(URLbrowse_Cbx.Text);
        }

        void GoBrowser(string inputUrl)
        {
            try
            {
                Uri uri;

                if (inputUrl.Contains("file:///"))
                {
                    string filePath = inputUrl.Replace("file:///", string.Empty);
                    if (File.Exists(filePath))
                    {
                        uri = new Uri(inputUrl);
                    }
                    else
                    {
                        throw new FileNotFoundException($"File not found: {filePath}");
                    }
                }
                else if (Uri.IsWellFormedUriString(inputUrl, UriKind.Absolute))
                {
                    uri = new Uri(inputUrl);
                }
                else if (!inputUrl.Contains(" ") && inputUrl.Contains("."))
                {
                    uri = new Uri("https://" + inputUrl);
                }
                else
                {
                    if (string.IsNullOrEmpty(Class_Var.URL_DEFAUT_WSEARCH))
                    {
                        try
                        {
                            if (lstUrlDfltCnf.Count > 0)
                                Class_Var.URL_DEFAUT_WSEARCH = lstUrlDfltCnf[3].ToString();
                        }
                        catch (ArgumentOutOfRangeException)
                        {
                            MessageBox.Show("The url_dflt_cnf.ost file is corrupted! Go to Ostium GitHub page to download this " +
                                "missing file or reinstall Ostium.", "File missing", MessageBoxButtons.OK, MessageBoxIcon.Exclamation);
                        }
                        catch (ArgumentException ex)
                        {
                            MessageBox.Show("Error! lstUrlDfltCnf GoBrowser: " + ex.Message, "Error!");
                        }
                    }

                    uri = new Uri(Class_Var.URL_DEFAUT_WSEARCH + Uri.EscapeDataString(inputUrl));
                }

                WBrowsew.Source = uri;
            }
            catch (Exception ex)
            {
                MessageBox.Show("Error! GoBrowser: " + ex.Message, "Error!");
            }
        }

        void Back_Btn_Click(object sender, EventArgs e)
        {
            WBrowsew.GoBack();
        }

        void Forward_Btn_Click(object sender, EventArgs e)
        {
            WBrowsew.GoForward();
        }

        void Refresh_Btn_Click(object sender, EventArgs e)
        {
            WBrowsew.Reload();
        }

        void Home_Btn_Click(object sender, EventArgs e)
        {
            if (string.IsNullOrEmpty(@Class_Var.URL_HOME))
            {
                try
                {
                    if (lstUrlDfltCnf.Count > 0)
                        @Class_Var.URL_HOME = lstUrlDfltCnf[1].ToString();
                }
                catch (ArgumentOutOfRangeException)
                {
                    MessageBox.Show("The url_dflt_cnf.ost file is corrupted! Go to Ostium GitHub page to download this " +
                        "missing file or reinstall Ostium.", "File missing", MessageBoxButtons.OK, MessageBoxIcon.Exclamation);
                }
                catch (ArgumentException ex)
                {
                    MessageBox.Show("Error! lstUrlDfltCnf Home_Btn_Click: " + ex.Message, "Error!");
                }
            }

            WBrowsew.Source = new Uri(@Class_Var.URL_HOME);
        }

        void Trad_Btn_Click(object sender, EventArgs e)
        {
            if (string.IsNullOrEmpty(@Class_Var.URL_TRAD_WEBPAGE))
            {
                try
                {
                    if (lstUrlDfltCnf.Count > 0)
                        @Class_Var.URL_TRAD_WEBPAGE = lstUrlDfltCnf[2].ToString();
                }
                catch (ArgumentOutOfRangeException)
                {
                    MessageBox.Show("The url_dflt_cnf.ost file is corrupted! Go to Ostium GitHub page to download this " +
                        "missing file or reinstall Ostium.", "File missing", MessageBoxButtons.OK, MessageBoxIcon.Exclamation);
                }
                catch (ArgumentException ex)
                {
                    MessageBox.Show("Error! lstUrlDfltCnf Trad_Btn_Click: " + ex.Message, "Error!");
                }
            }

            string formatURI = Regex.Replace(Class_Var.URL_TRAD_WEBPAGE, "replace_query", WBrowsew.Source.AbsoluteUri);
            WBrowsew.Source = new Uri(@formatURI);
        }

        void CopyURL_Btn_Click(object sender, EventArgs e)
        {
            string textData = WBrowsew.Source.AbsoluteUri;
            Clipboard.SetData(DataFormats.Text, textData);
            Console.Beep(1500, 400);
        }

        void Mute_Btn_Click(object sender, EventArgs e)
        {
            try
            {
                WBrowsew.CoreWebView2.IsMuted = !WBrowsew.CoreWebView2.IsMuted;

                bool isDocumentPlayingAudio = WBrowsew.CoreWebView2.IsDocumentPlayingAudio;
                bool isMuted = WBrowsew.CoreWebView2.IsMuted;

                if (isDocumentPlayingAudio)
                {
                    if (isMuted)
                    {
                        Mute_Btn.Text = "🔈";
                        Mute_Btn.ForeColor = Color.Red;
                    }
                    else
                    {
                        Mute_Btn.Text = "🔊";
                        Mute_Btn.ForeColor = Color.Lime;
                    }
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show("Error! Mute_Btn_Click: " + ex.Message, "Error!");
            }
        }
        #endregion

        void JavaScriptToggle_Btn_Click(object sender, EventArgs e)
        {
            try
            {
                if (WBrowsew?.CoreWebView2?.Settings != null)
                {
                    var settings = WBrowsew.CoreWebView2.Settings;
                    settings.IsScriptEnabled = !settings.IsScriptEnabled;

                    UpdateButtonState(settings.IsScriptEnabled);
                }
                else
                {
                    MessageBox.Show("WebView2 is not initialized.", "Error", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show($"An error occurred: {ex.Message}", "Error", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        void UpdateButtonState(bool isScriptEnabled)
        {
            if (isScriptEnabled)
            {
                JavaScriptToggle_Btn.Text = "JavaScript Enabled";
                JavaScriptToggle_Btn.ForeColor = Color.Lime;
            }
            else
            {
                JavaScriptToggle_Btn.Text = "JavaScript Disabled";
                JavaScriptToggle_Btn.ForeColor = Color.Red;
            }
        }

        void OnKey_URLbrowse(object sender, KeyPressEventArgs e)
        {
            if (e.KeyChar == (char)Keys.Enter)
            {
                e.Handled = true;
                GoBrowser(URLbrowse_Cbx.Text);
            }
        }

        ///
        /// <summary>
        /// Cookies save
        /// </summary>
        /// <param value="URLs">Saved cookies only if SaveCookies_Chk checked = True,  by default is False</param>
        /// 
        async Task GetCookie(string URLs)
        {
            try
            {
                List<CoreWebView2Cookie> cookieList = await WBrowsew.CoreWebView2.CookieManager.GetCookiesAsync(URLs);
                StringBuilder cookieResult = new StringBuilder(cookieList.Count + " cookie(s) received from " + URLs + " [DATE] " + DateTime.Now.ToString("F"));

                for (int i = 0; i < cookieList.Count; ++i)
                {
                    CoreWebView2Cookie cookie = WBrowsew.CoreWebView2.CookieManager.CreateCookieWithSystemNetCookie(cookieList[i].ToSystemNetCookie());
                    cookieResult.Append($"\n\r{cookie.Name} {cookie.Value} {(cookie.IsSession ? "[session cookie]" : cookie.Expires.ToString("G"))}");
                }

                CreateData(Application.StartupPath + @"\cookie.txt", cookieResult.ToString());
                CreateData(Application.StartupPath + @"\cookie.txt", "\r\n+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+\r\n");
            }
            catch
            { }
        }

        void CreateData(string fileName, string fileValue)
        {
            try
            {
                using (StreamWriter file_create = File.AppendText(fileName))
                {
                    file_create.WriteLine(fileValue);
                }
            }
            catch
            { }
        }
    }
}
