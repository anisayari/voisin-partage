using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

class Voisin : ApplicationContext {
    const string Home = "http://127.0.0.1:47831";
    const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    const string AppKey = @"Software\VoisinPartage";
    static readonly string LoginShortcut = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.Startup), "Voisin Partage.lnk");
    readonly NotifyIcon icon = new NotifyIcon();
    readonly ContextMenuStrip menu = new ContextMenuStrip();
    readonly CookieContainer cookies = new CookieContainer();
    readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
    readonly ToolStripMenuItem title, web, qr, toggle, login;
    Dictionary<string, object> invitation;
    bool active, updating;
    Form qrWindow;
    string lastCode;

    static bool LaunchAtLogin() {
        return File.Exists(LoginShortcut) ||
            Registry.GetValue(@"HKEY_CURRENT_USER\" + RunKey, "VoisinPartage", null) != null;
    }
    static void SetLogin(bool enabled) {
        if (enabled) {
            dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
            dynamic link = shell.CreateShortcut(LoginShortcut);
            link.TargetPath = Application.ExecutablePath;
            link.WorkingDirectory = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ".."));
            link.Arguments = "--login";
            link.Save();
        } else File.Delete(LoginShortcut);
        // Retire the older Run entry only once its replacement is saved.
        using (var key = Registry.CurrentUser.OpenSubKey(RunKey, true)) {
            if (key != null) key.DeleteValue("VoisinPartage", false);
        }
    }
    [STAThread] static void Main(string[] args) {
        if (Array.IndexOf(args, "--enable-login") >= 0) {
            try { SetLogin(true); }
            catch (Exception) { Environment.ExitCode = 1; }
            return;
        }
        bool first;
        using (var mutex = new Mutex(true, @"Local\VoisinPartageMenu", out first)) {
            if (!first) {
                if (Array.IndexOf(args, "--login") < 0) Process.Start(Home);
                return;
            }
            Application.EnableVisualStyles();
            Application.Run(new Voisin());
        }
    }
    ToolStripMenuItem Item(string label, EventHandler handler) {
        var item = new ToolStripMenuItem(label);
        if (handler != null) item.Click += handler;
        menu.Items.Add(item);
        return item;
    }
    Voisin() {
        title = Item("Voisin", null); title.Enabled = false;
        web = Item("Open web interface", (s,e) => Process.Start(Home));
        qr = Item("Show QR code", (s,e) => ShowQR());
        menu.Items.Add(new ToolStripSeparator());
        toggle = Item("Turn on Voisin", async (s,e) => await SetActive(!active));
        login = Item("Launch at login", (s,e) => {
            try { SetLogin(!LaunchAtLogin()); }
            catch (Exception ex) { MessageBox.Show(ex.Message, "Voisin"); }
            DrawMenu();
        });
        Item("Windows network settings", (s,e) => Process.Start("ms-settings:network-status"));
        menu.Items.Add(new ToolStripSeparator());
        Item("Quit Voisin", async (s,e) => {
            if (active && !await Stop()) return;
            icon.Visible = false; timer.Stop(); icon.Dispose(); ExitThread();
        });
        using (var b = new Bitmap(32,32))
        using (var g = Graphics.FromImage(b))
        using (var brush = new SolidBrush(Color.FromArgb(95,65,194)))
        using (var pen = new Pen(Color.White, 2.8f)) {
            g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            g.FillEllipse(brush,0,0,31,31);
            g.DrawLines(pen, new Point[]{new Point(7,12),new Point(24,12),new Point(19,7)});
            g.DrawLines(pen, new Point[]{new Point(25,20),new Point(8,20),new Point(13,25)});
            var handle = b.GetHicon();
            using (var temp = Icon.FromHandle(handle)) icon.Icon = (Icon)temp.Clone();
            DestroyIcon(handle);
        }
        icon.Text = "Voisin · Local file sharing"; icon.ContextMenuStrip = menu; icon.Visible = true;
        icon.MouseClick += (s,e) => { if (e.Button == MouseButtons.Left) menu.Show(Cursor.Position); };
        DrawMenu();
        timer.Interval = 2000;
        timer.Tick += async (s,e) => await Refresh();
        timer.Start();
        Application.Idle += FirstIdle;
    }
    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr handle);
    async void FirstIdle(object sender, EventArgs e) {
        Application.Idle -= FirstIdle;
        await Refresh();
        if (!active && !Object.Equals(Registry.GetValue(@"HKEY_CURRENT_USER\" + AppKey, "Disabled", 0), 1)) await SetActive(true);
    }
    async Task<Dictionary<string, object>> Api(string route, bool post = false) {
        return await Task.Run(() => {
            var req = (HttpWebRequest)WebRequest.Create(Home + "/api/" + route);
            req.Proxy = null; req.CookieContainer = cookies; req.Timeout = 2000; req.ReadWriteTimeout = 2000;
            if (post) { req.Method = "POST"; req.ContentLength = 0; req.Headers["X-Voisin"] = "1"; }
            using (var response = req.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream()))
                return new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
        });
    }
    async Task Refresh() {
        if (updating) return;
        updating = true;
        try {
            Dictionary<string, object> state = null;
            try { state = await Api("tray"); }
            catch (WebException e) {
                var res = e.Response as HttpWebResponse;
                if (res == null || res.StatusCode != HttpStatusCode.Unauthorized) throw;
                res.Dispose();
            }
            if (state == null) { await Api("pair", true); state = await Api("tray"); }
            active = true; invitation = state["invitation"] as Dictionary<string, object>;
        } catch { active = false; invitation = null; }
        finally { updating = false; DrawMenu(); }
    }
    void DrawMenu() {
        title.Text = !active ? "Voisin · Off" : invitation == null ? "Voisin · This computer only" : "Voisin · Sharing is on";
        toggle.Text = active ? "Turn off Voisin" : "Turn on Voisin";
        web.Enabled = active; qr.Enabled = invitation != null;
        login.Checked = LaunchAtLogin();
        if (qrWindow != null && (invitation == null || lastCode != (string)invitation["code"])) qrWindow.Close();
    }
    async Task<bool> Stop() {
        try { await Api("stop", true); return true; }
        catch (Exception e) { MessageBox.Show(e.Message, "Voisin"); return false; }
    }
    async Task SetActive(bool enable) {
        toggle.Enabled = false;
        try {
            if (enable) {
                var root = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ".."));
                Process.Start(new ProcessStartInfo("node.exe", "server.js") {
                    WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true });
                await Task.Delay(600);
            } else if (!await Stop()) return;
            Registry.SetValue(@"HKEY_CURRENT_USER\" + AppKey, "Disabled", enable ? 0 : 1);
            await Refresh();
        } catch (Exception e) { MessageBox.Show(e.Message, "Voisin"); }
        finally { toggle.Enabled = true; }
    }
    void ShowQR() {
        if (invitation == null) return;
        if (qrWindow != null) { qrWindow.Activate(); return; }
        var window = new Form { Text = "Voisin · Pair a device", ClientSize = new Size(330,330),
            StartPosition = FormStartPosition.CenterScreen, FormBorderStyle = FormBorderStyle.FixedDialog, MaximizeBox = false };
        var data = Convert.FromBase64String(((string)invitation["qr"]).Split(',')[1]);
        var photo = new PictureBox { Size = new Size(200,200), Location = new Point(65,12) };
        using (var stream = new MemoryStream(data)) using (var image = Image.FromStream(stream)) photo.Image = new Bitmap(image);
        lastCode = (string)invitation["code"];
        var label = new Label { Text = lastCode.Insert(4, " ") + Environment.NewLine + (string)invitation["url"],
            Location = new Point(5,218), Size = new Size(320,82), TextAlign = ContentAlignment.MiddleCenter, Font = new Font("Segoe UI", 13) };
        window.Controls.Add(photo); window.Controls.Add(label);
        qrWindow = window;
        window.FormClosed += (s,e) => { photo.Image.Dispose(); qrWindow = null; };
        window.Show();
    }
}
