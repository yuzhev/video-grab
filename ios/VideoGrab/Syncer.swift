// 把视频下载网站上下好的视频和图片自动存进相册（本人 2026-12-05：「增加一下自动保存到我手机里，不要每次我都手动点存到相册」）。
// - 打开 App（或系统在后台偶尔唤醒）时：读网站上的下载记录 → 没存过的一条条下到手机 → 存进相册 → 记下存过了。
// - 只要「添加到相册」的权限（不读你的相册）。
// - 存过的记在手机上（UserDefaults），换手机或删了 App 会重新问要不要存已有的。
import Foundation
import Photos
import SwiftUI
import WebKit
import Network

struct Job: Decodable, Identifiable {
    struct FileItem: Decodable { let type: String; let index: Int; let ext: String }
    let id: String
    let status: String
    let kind: String?
    let title: String?
    let author: String?
    let platform: String?
    let created: Double?
    let files: [FileItem]?
    let phoneSaved: Bool?
}

struct ServerState: Decodable {
    struct Lan: Decodable { let id: String; let urls: [String] }
    let jobs: [Job]
    let lan: Lan?
}

enum SyncError: LocalizedError {
    case needLogin, server(String), photos
    var errorDescription: String? {
        switch self {
        case .needLogin: return "要先登录"
        case .server(let text): return text
        case .photos: return "没有存相册的权限：到「设置 → 隐私与安全性 → 照片 → 视频下载」里选「仅添加」"
        }
    }
}

@MainActor
final class Syncer: ObservableObject {
    @AppStorage("server") var server = "https://video.example.com"
    @AppStorage("baselineDone") var baselineDone = false
    @Published var loggedIn = false
    @Published var busy = false
    @Published var line = ""
    @Published var error: String?
    @Published var pendingExisting: Int?      // 第一次：网站上已经有的条数，等本人选存不存
    @Published var savedCount = UserDefaults.standard.stringArray(forKey: "saved")?.count ?? 0
    @Published var lastSync: Date? = UserDefaults.standard.object(forKey: "lastSync") as? Date
    @Published var flash: String?             // 底部小条上闪一下的消息（存好了 N 个）
    @Published var update: AppVersion?        // 网站上有更新的安装包
    @Published var updating = false
    weak var web: WKWebView?
    private var timer: Timer?
    @AppStorage("wifiOnly") var wifiOnly = true          // 只在 Wi-Fi 下自动存相册（用流量时先不存）
    @Published var viaLan = false                         // 这次是不是直接从局域网里的 Mac 取的
    private var onCellular = false
    private let pathMonitor = NWPathMonitor()

    private var watching = false
    func startNetworkWatch() {
        guard !watching else { return }
        watching = true
        pathMonitor.pathUpdateHandler = { [weak self] path in
            let cellular = path.usesInterfaceType(.cellular) && !path.usesInterfaceType(.wifi) && !path.usesInterfaceType(.wiredEthernet)
            Task { @MainActor in self?.onCellular = cellular }
        }
        pathMonitor.start(queue: DispatchQueue(label: "net"))
    }

    // 和 Mac 在同一个 Wi-Fi：试网站给的局域网地址，1.5 秒内连得上、编号对得上，就直接从 Mac 取（本人 12-05）
    private func findLan(_ lan: ServerState.Lan?) async -> URL? {
        guard let lan else { return nil }
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 1.5
        config.waitsForConnectivity = false
        let session = URLSession(configuration: config)
        for text in lan.urls {
            guard let url = URL(string: text) else { continue }
            if let (data, response) = try? await session.data(from: url.appendingPathComponent("api/ping")),
               (response as? HTTPURLResponse)?.statusCode == 200,
               let reply = try? JSONSerialization.jsonObject(with: data) as? [String: Any], reply["id"] as? String == lan.id {
                return url
            }
        }
        return nil
    }

    // 局域网地址不在登录 Cookie 的域名里：手动带上同一个登录 Cookie
    private var loginCookieHeader: String {
        (HTTPCookieStorage.shared.cookies(for: base) ?? []).filter { $0.name == "vg_key" }.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
    }

    struct AppVersion: Decodable { let build: Int; let size: Int? }

    private var saved: Set<String> {
        get { Set(UserDefaults.standard.stringArray(forKey: "saved") ?? []) }
        set {
            // 只留最近 5000 条记录就够了（网站上的文件 7 天就删）
            UserDefaults.standard.set(Array(newValue.suffix(5000)), forKey: "saved")
            savedCount = newValue.count
        }
    }

    var baseURL: URL { URL(string: server.trimmingCharacters(in: .whitespaces)) ?? URL(string: "https://video.example.com")! }
    private var base: URL { baseURL }

    // ---------- 和网页共用登录 ----------
    // 网页（WKWebView）和 App 自己下载用的是两套 Cookie：登录在网页上做，做完复制一份给 App
    func copyCookiesFromWeb() async {
        let store = WKWebsiteDataStore.default().httpCookieStore
        let cookies = await store.allCookies()
        for cookie in cookies where base.host?.hasSuffix(cookie.domain.trimmingCharacters(in: CharacterSet(charactersIn: "."))) == true {
            HTTPCookieStorage.shared.setCookie(cookie)
        }
    }
    func copyCookiesToWeb() async {
        let store = WKWebsiteDataStore.default().httpCookieStore
        for cookie in HTTPCookieStorage.shared.cookies(for: base) ?? [] { await store.setCookie(cookie) }
    }

    // 告诉网页哪些已经整条存进相册了（顺便告诉它「只在 Wi-Fi 下存」开没开）
    func pushSavedToWeb() {
        guard let web else { return }
        web.evaluateJavaScript("window.__videoGrabApp && (window.__videoGrabApp.wifiOnly = \(wifiOnly ? "true" : "false"), window.__videoGrabApp.lan = \(viaLan ? "true" : "false"));", completionHandler: nil)
        let ids = Array(Set(saved.compactMap { $0.split(separator: ":").first.map(String.init) }))
        guard let data = try? JSONSerialization.data(withJSONObject: ids), let json = String(data: data, encoding: .utf8) else { return }
        web.evaluateJavaScript("window.__appSaved = \(json); window.__appRefresh && window.__appRefresh();", completionHandler: nil)
    }

    // App 开着时每 20 秒看一次有没有新下好的
    func startTimer() {
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: 20, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.sync(quiet: true) }
        }
    }
    func stopTimer() { timer?.invalidate(); timer = nil }

    // ---------- 更新 ----------
    func checkUpdate() async {
        guard let (data, response) = try? await URLSession.shared.data(from: base.appendingPathComponent("app/version.json")),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let info = try? JSONDecoder().decode(AppVersion.self, from: data) else { return }
        let mine = Int(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0") ?? 0
        update = info.build > mine ? info : nil
    }

    // 下载新安装包，交给分享面板（本人选「全能签」签名安装）
    func downloadUpdate() async -> URL? {
        updating = true
        defer { updating = false }
        do {
            let (temp, response) = try await URLSession.shared.download(from: base.appendingPathComponent("app/VideoGrab_no_sign.ipa"))
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw SyncError.server("新版本没下下来") }
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("update", isDirectory: true)
            try? FileManager.default.removeItem(at: dir)
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let file = dir.appendingPathComponent("VideoGrab_no_sign.ipa")
            try FileManager.default.moveItem(at: temp, to: file)
            return file
        } catch {
            self.error = error.localizedDescription
            return nil
        }
    }

    // ---------- 登录 ----------
    func login(username: String, password: String) async {
        await postLogin(["username": username, "password": password])
    }
    func login(key: String) async {
        await postLogin(["key": key.trimmingCharacters(in: .whitespacesAndNewlines)])
    }
    private func postLogin(_ body: [String: String]) async {
        error = nil
        do {
            var request = URLRequest(url: base.appendingPathComponent("api/login"))
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
            let (data, response) = try await URLSession.shared.data(for: request)
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw SyncError.server(message(data) ?? "没登录上") }
            loggedIn = true
            await sync()
        } catch {
            self.error = error.localizedDescription
        }
    }

    func logout() {
        for cookie in HTTPCookieStorage.shared.cookies(for: base) ?? [] { HTTPCookieStorage.shared.deleteCookie(cookie) }
        loggedIn = false
    }

    func checkLogin() async {
        loggedIn = (try? await fetchState()) != nil
    }

    // ---------- 同步 ----------
    // 第一次用：本人选「网站上已有的也存」或「只存以后新下的」
    func decideExisting(saveThem: Bool) async {
        if !saveThem, let state = try? await fetchState() {
            var set = saved
            for job in state.jobs where job.status == "done" { for key in keys(of: job) { set.insert(key) } }
            saved = set
        }
        baselineDone = true
        pendingExisting = nil
        await sync()
    }

    func sync(deadline: Date? = nil, quiet: Bool = false) async {
        if busy { return }
        if !quiet { busy = true }
        error = nil
        defer { busy = false; pushSavedToWeb() }
        if !quiet { await checkUpdate() }
        do {
            let status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
            guard status == .authorized || status == .limited else { throw SyncError.photos }
            if wifiOnly && onCellular {
                line = "在用流量，连上 Wi-Fi 再存进相册"
                return
            }
            let state = try await fetchState()
            loggedIn = true
            let done = state.jobs.filter { $0.status == "done" && $0.phoneSaved != true }.sorted { ($0.created ?? 0) < ($1.created ?? 0) }
            if !baselineDone {
                let count = done.filter { job in keys(of: job).contains { !saved.contains($0) } }.count
                if count > 0 { pendingExisting = count; line = ""; return }
                baselineDone = true
            }
            var todo = done.flatMap { job in items(of: job).filter { !saved.contains($0.key) } }
            // 有要存的才去试局域网
            if !todo.isEmpty, let lanBase = await findLan(state.lan) {
                viaLan = true
                todo = todo.map { $0.rebased(from: base, to: lanBase) }
            } else { viaLan = false }
            if todo.isEmpty {
                line = "都存好了"
            } else {
                busy = true
            }
            // 同时取 4 个文件（本人 12-05：下载快了但存相册太慢，全部都在等）；取到一个就存进相册、记下来
            var finished = 0, failedCount = 0, bytes: Int64 = 0
            var index = 0
            var firstError: Error?
            let total = todo.count
            await withTaskGroup(of: (Item, Int64?, Error?).self) { group in
                func launchNext() {
                    guard index < todo.count else { return }
                    if let deadline, Date() > deadline { return }
                    let item = todo[index]; index += 1
                    group.addTask { @MainActor in
                        do { return (item, try await self.save(item), nil) } catch { return (item, nil, error) }
                    }
                }
                for _ in 0..<4 { launchNext() }
                while let (item, size, error) = await group.next() {
                    if let size {
                        finished += 1; bytes += size
                        var set = saved
                        set.insert(item.key)
                        saved = set
                        // 这一条的文件都存好了：让网站删 Mac 上的
                        if let job = done.first(where: { $0.id == item.jobId }), keys(of: job).allSatisfy({ set.contains($0) }) {
                            await markSaved(job.id)
                        }
                    } else {
                        failedCount += 1
                        if firstError == nil { firstError = error }
                        if case SyncError.needLogin? = error as? SyncError { group.cancelAll(); break }
                    }
                    line = "\(viaLan ? "同一个 Wi-Fi，直接从 Mac 取 · " : "")正在存进相册 \(finished) / \(total) 个（\(String(format: "%.0f", Double(bytes) / 1_048_576)) MB）：\(item.title)"
                    launchNext()
                }
            }
            if let firstError, finished == 0 { throw firstError }
            if failedCount > 0 { self.error = "有 \(failedCount) 个没存成，下次打开会再试" }
            if let deadline, Date() > deadline { line = "后台时间到了，下次接着存" }
            if finished > 0 && (deadline == nil || Date() <= deadline!) {
                line = "存好了 \(finished) 个"
                showFlash("已存进相册 \(finished) 个")
            }
            lastSync = Date()
            UserDefaults.standard.set(lastSync, forKey: "lastSync")
        } catch SyncError.needLogin {
            loggedIn = false          // 没登录：网页上会显示登录框，这里不报错
        } catch {
            self.error = error.localizedDescription
        }
    }

    // ---------- 细节 ----------
    struct Item {
        let key: String; let url: URL; let ext: String; let isVideo: Bool; let title: String; let jobId: String
        var lan = false
        func rebased(from: URL, to: URL) -> Item {
            let path = url.absoluteString.replacingOccurrences(of: from.absoluteString.hasSuffix("/") ? from.absoluteString : from.absoluteString + "/", with: "")
            var copy = Item(key: key, url: to.appendingPathComponent(path), ext: ext, isVideo: isVideo, title: title, jobId: jobId)
            copy.lan = true
            return copy
        }
    }

    private func keys(of job: Job) -> [String] { items(of: job).map(\.key) }

    private func items(of job: Job) -> [Item] {
        let title = job.title ?? "视频"
        if job.kind == "images", let files = job.files {
            return files.map { f in
                let path = "files/\(job.id)/\(f.index)\(f.type == "live" ? "-live" : "")"
                let ext = f.ext.split(separator: ".").last.map(String.init) ?? "jpg"
                return Item(key: "\(job.id):\(f.type):\(f.index)", url: base.appendingPathComponent(path), ext: ext, isVideo: f.type == "live" || ext == "mp4", title: "\(title)（第 \(f.index) 张）", jobId: job.id)
            }
        }
        return [Item(key: "\(job.id):video", url: base.appendingPathComponent("files/\(job.id)"), ext: "mp4", isVideo: true, title: title, jobId: job.id)]
    }

    private func fetchState() async throws -> ServerState {
        let (data, response) = try await URLSession.shared.data(from: base.appendingPathComponent("api/state"))
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        if code == 401 { throw SyncError.needLogin }
        guard code == 200 else { throw SyncError.server("网站出错了（\(code)）") }
        return try JSONDecoder().decode(ServerState.self, from: data)
    }

    @discardableResult
    private func save(_ item: Item) async throws -> Int64 {
        var request = URLRequest(url: item.url)
        if item.lan {
            request.httpShouldHandleCookies = false
            request.setValue(loginCookieHeader, forHTTPHeaderField: "Cookie")
        }
        let (temp, response) = try await URLSession.shared.download(for: request)
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        if code == 401 { throw SyncError.needLogin }
        guard code == 200 else { try? FileManager.default.removeItem(at: temp); throw SyncError.server("下载「\(item.title)」失败（\(code)）") }
        // 相册要靠扩展名认格式
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).appendingPathExtension(item.ext)
        try FileManager.default.moveItem(at: temp, to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let size = (try? FileManager.default.attributesOfItem(atPath: file.path)[.size] as? Int64) ?? 0
        try await PHPhotoLibrary.shared().performChanges {
            let request = PHAssetCreationRequest.forAsset()
            let options = PHAssetResourceCreationOptions()
            options.shouldMoveFile = false
            request.addResource(with: item.isVideo ? .video : .photo, fileURL: file, options: options)
        }
        return size
    }

    func flashMessage(_ text: String) { showFlash(text) }
    func reloadWeb() { web?.evaluateJavaScript("window.__appReload && window.__appReload();", completionHandler: nil) }

    // 一整条（视频、或图文的每张图）都存进相册了：告诉网站，它会删掉 Mac 上的那份（本人 12-05：不用在 Mac 上留）
    private func markSaved(_ jobId: String) async {
        var request = URLRequest(url: base.appendingPathComponent("api/jobs/\(jobId)/saved"))
        request.httpMethod = "POST"
        request.setValue("1", forHTTPHeaderField: "X-Video-Grab")
        _ = try? await URLSession.shared.data(for: request)
    }

    private func showFlash(_ text: String) {
        flash = text
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            if flash == text { flash = nil }
        }
    }

    private func message(_ data: Data) -> String? {
        (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
    }
}
