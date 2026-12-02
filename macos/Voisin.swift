import AppKit
import ServiceManagement

@MainActor
final class MenuApp: NSObject, NSApplicationDelegate, NSMenuDelegate {
    let url = URL(string: "http://127.0.0.1:47831")!
    let status = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    let menu = NSMenu()
    var child: Process?
    var polling = false
    var state: [String: Any]?
    var timer: Timer?

    func applicationDidFinishLaunching(_ note: Notification) {
        status.button?.image = NSImage(systemSymbolName: "arrow.left.arrow.right.circle.fill", accessibilityDescription: "Voisin")
        status.button?.toolTip = "Voisin · Partage local"
        status.menu = menu
        menu.delegate = self
        rebuild()
        Task {
            await refresh()
            if state == nil && !UserDefaults.standard.bool(forKey: "disabled") { startServer() }
        }
        timer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.refresh() }
        }
    }

    func request(_ route: String, post: Bool = false) async throws -> [String: Any] {
        var req = URLRequest(url: url.appendingPathComponent(route))
        req.timeoutInterval = 2
        if post { req.httpMethod = "POST"; req.setValue("1", forHTTPHeaderField: "X-Voisin") }
        let (data, response) = try await URLSession.shared.data(for: req)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200,
              let result = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw NSError(domain: "Voisin", code: 1, userInfo: [NSLocalizedDescriptionKey: "Commande indisponible."])
        }
        return result
    }

    func refresh() async {
        guard !polling else { return }
        polling = true
        defer { polling = false; rebuild() }
        do {
            if let current = try? await request("api/state") { state = current; return }
            _ = try await request("api/pair", post: true)
            state = try await request("api/state")
        } catch { state = nil }
    }

    func rebuild() {
        menu.removeAllItems()
        let invitation = state?["invitation"] as? [String: Any]
        menu.addItem(withTitle: state == nil ? "Voisin · Désactivé" : invitation == nil ? "Voisin · Accès local uniquement" : "Voisin · Partage actif", action: nil, keyEquivalent: "")
        func item(_ title: String, _ action: Selector, _ enabled: Bool = true) -> NSMenuItem {
            let entry = menu.addItem(withTitle: title, action: action, keyEquivalent: "")
            entry.target = self; entry.isEnabled = enabled
            return entry
        }
        menu.autoenablesItems = false
        _ = item("Ouvrir l’interface web", #selector(openWeb), state != nil)
        _ = item("Afficher le QR code", #selector(showQR), invitation != nil)
        menu.addItem(.separator())
        _ = item(state == nil ? "Activer Voisin" : "Désactiver Voisin", #selector(toggle))
        _ = item("Autoriser ce réseau domestique…", #selector(trust), state != nil && invitation == nil)
        _ = item("Oublier le réseau autorisé", #selector(forget), state != nil)
        let login = item("Lancer à l’ouverture de session", #selector(toggleLogin))
        login.state = SMAppService.mainApp.status == .enabled ? .on : .off
        menu.addItem(.separator())
        _ = item("Quitter Voisin", #selector(quit))
    }

    func alert(_ text: String) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert(); alert.messageText = text; alert.runModal()
    }
    func startServer() {
        guard child?.isRunning != true, let root = Bundle.main.resourceURL else { return }
        let proc = Process()
        proc.executableURL = root.appendingPathComponent("node")
        proc.arguments = [root.appendingPathComponent("service/server.js").path]
        do { try proc.run(); child = proc } catch { alert(error.localizedDescription) }
    }
    @objc func openWeb() { NSWorkspace.shared.open(url) }
    @objc func showQR() {
        guard let info = state?["invitation"] as? [String: Any], let dataURL = info["qr"] as? String,
              let raw = dataURL.components(separatedBy: ",").last, let bytes = Data(base64Encoded: raw),
              let image = NSImage(data: bytes) else { return }
        let panel = NSAlert()
        panel.messageText = "Associer un appareil"
        panel.informativeText = [info["url"] as? String, info["code"] as? String].compactMap { $0 }.joined(separator: "\n")
        let view = NSImageView(frame: NSRect(x: 0, y: 0, width: 200, height: 200))
        view.image = image; panel.accessoryView = view
        NSApp.activate(ignoringOtherApps: true); panel.runModal()
    }
    @objc func toggle() {
        let disable = state != nil
        Task {
            do {
                if disable { _ = try await request("api/stop", post: true); state = nil }
                else { startServer() }
                UserDefaults.standard.set(disable, forKey: "disabled"); rebuild()
            } catch { alert(error.localizedDescription) }
        }
    }
    @objc func trust() {
        let prompt = NSAlert()
        prompt.messageText = "Autoriser les transferts sur ce réseau ?"
        prompt.informativeText = "Choisis cette option uniquement sur ton réseau domestique. Les fichiers circulent en HTTP."
        prompt.addButton(withTitle: "Autoriser"); prompt.addButton(withTitle: "Annuler")
        if prompt.runModal() == .alertFirstButtonReturn { configure("trust") }
    }
    @objc func forget() { configure("forget") }
    func configure(_ action: String) {
        Task { do { _ = try await request("api/network/" + action, post: true) } catch { alert(error.localizedDescription) } }
    }
    @objc func toggleLogin() {
        Task {
            do {
                if SMAppService.mainApp.status == .enabled { try await SMAppService.mainApp.unregister() }
                else if SMAppService.mainApp.status == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }
                else { try SMAppService.mainApp.register()
                    if SMAppService.mainApp.status == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }
                }
                rebuild()
            } catch { alert(error.localizedDescription) }
        }
    }
    @objc func quit() {
        Task { if state != nil { _ = try? await request("api/stop", post: true) }; NSApp.terminate(nil) }
    }
    func applicationWillTerminate(_ note: Notification) { if child?.isRunning == true { child?.terminate() } }
}

@main struct Voisin {
    @MainActor static func main() {
        let app = NSApplication.shared
        let controller = MenuApp()
        app.setActivationPolicy(.accessory)
        app.delegate = controller
        withExtendedLifetime(controller) { app.run() }
    }
}
