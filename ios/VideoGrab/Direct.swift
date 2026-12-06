// 手机直接从平台下（本人 2026-12-05：「能不能不要这么麻烦，直接下到手机里」）：
//   网站（Mac）只解析出原片在平台服务器上的地址 → 手机用 iOS 后台下载直接从平台下（切出 App、锁屏也接着下）
//   → B 站画面和声音分开的，在手机上合成 → 存进相册 → 告诉网站记一条下载记录（Mac 上不留文件）。
//   手机下不动（地址只认 Mac 那边的网络之类）：自动交给 Mac 下，下好后照旧由 App 存进相册。
import AVFoundation
import Foundation
import Photos
import UIKit

struct PhonePlan: Codable {
    struct Part: Codable { let kind: String; let urls: [String]; let label: String? }
    struct Image: Codable { let urls: [String]; let live: [String]; let label: String? }
    let platform: String?
    let id: String?
    let title: String?
    let author: String?
    let cover: String?
    let referer: String?
    let kind: String
    let notes: [String]?
    let headers: [String: String]
    let parts: [Part]
    let images: [Image]
}

struct ResolveReply: Codable { let input: String; let plan: PhonePlan }

// 下到手机上的临时文件放这里（存进相册后就删）。放在类外面，后台回调线程也能直接用
let directRoot: URL = {
    let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("direct", isDirectory: true)
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
}()
func directDestination(for desc: String) -> URL {
    directRoot.appendingPathComponent(desc.replacingOccurrences(of: "|", with: "-") + "-" + String(UUID().uuidString.prefix(6)))
}

// 一条要下的作品，拆成几个文件（画面 / 声音 / 每张图 / 实况）
struct DirectTask: Codable {
    struct Item: Codable {
        let role: String          // video+audio | video | audio | image | live
        let index: Int            // 图文第几张（从 1 开始）
        let urls: [String]
        var attempt = 0
        var file: String?         // 下好后在本地的文件名
        var failed = false
        var bytes: Int64 = 0
        var total: Int64 = 0
    }
    let id: String
    let input: String
    let plan: PhonePlan
    var items: [Item]
    var finishing = false

    var progress: Double {
        let total = items.reduce(Int64(0)) { $0 + max($1.total, $1.bytes) }
        let done = items.reduce(Int64(0)) { $0 + ($1.file != nil ? max($1.total, $1.bytes) : $1.bytes) }
        if total == 0 { return Double(items.filter { $0.file != nil }.count) / Double(max(items.count, 1)) }
        return Double(done) / Double(total)
    }
}

@MainActor
final class DirectDownloads: ObservableObject {
    static let shared = DirectDownloads()
    @Published private(set) var tasks: [DirectTask] = []
    @Published var message: String?
    weak var syncer: Syncer?
    var backgroundDone: (() -> Void)?

    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.background(withIdentifier: "com.example.videograb.direct")
        config.sessionSendsLaunchEvents = true
        config.isDiscretionary = false
        return URLSession(configuration: config, delegate: DirectDelegate.shared, delegateQueue: nil)
    }()

    private var root: URL { directRoot }

    init() {
        if let data = UserDefaults.standard.data(forKey: "directTasks"), let saved = try? JSONDecoder().decode([DirectTask].self, from: data) {
            tasks = saved
        }
        _ = session   // 把系统在后台替我们下完的接回来
        Task { await recheck(coldStart: true) }
    }

    // 核对一遍：App 被关掉、更新、重装后，系统那边的下载会没了，但这里记的进度还在，提示就一直卡着（12-06 卡在 13%）。
    // 没在下的重新下（地址过期了会一个个试完，最后交给网站下）；存相册存到一半被打断的，刚启动时重新收尾
    // （切回前台时不碰「正在存」的，免得同一条存两遍）。
    func recheck(coldStart: Bool = false) async {
        let alive = Set(await session.allTasks.compactMap(\.taskDescription))
        for task in tasks {
            if task.finishing {
                guard coldStart else { continue }
                guard let t = tasks.firstIndex(where: { $0.id == task.id }) else { continue }
                tasks[t].finishing = false
                checkDone(task.id)
                continue
            }
            for (i, item) in task.items.enumerated() where item.file == nil && !item.failed && !alive.contains("\(task.id)|\(i)") {
                launch(taskId: task.id, item: i)
            }
        }
    }

    // 提示框上的「取消」：停掉所有手机直接下载，删掉下了一半的文件
    func cancelAll() async {
        for t in await session.allTasks { t.cancel() }
        for task in tasks { for item in task.items { if let f = item.file { try? FileManager.default.removeItem(at: root.appendingPathComponent(f)) } } }
        tasks = []
        persist()
        message = nil
    }

    var summary: String? {
        guard let task = tasks.first else { return nil }
        let title = task.plan.title ?? "视频"
        let more = tasks.count > 1 ? "（还有 \(tasks.count - 1) 条）" : ""
        return task.finishing ? "正在存进相册：\(title)\(more)" : "下载到手机 \(Int(task.progress * 100))%：\(title)\(more)"
    }

    // 网页上点了「下载」
    func start(text: String) async {
        guard let syncer else { return }
        message = "正在解析…"
        do {
            var request = URLRequest(url: syncer.baseURL.appendingPathComponent("api/resolve"))
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue("1", forHTTPHeaderField: "X-Video-Grab")
            request.httpBody = try JSONSerialization.data(withJSONObject: ["text": text])
            request.timeoutInterval = 90
            let (data, response) = try await URLSession.shared.data(for: request)
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard code == 200 else {
                let error = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
                message = error ?? (code == 401 ? "要先登录" : "解析失败（\(code)）")
                return
            }
            let reply = try JSONDecoder().decode(ResolveReply.self, from: data)
            var items: [DirectTask.Item] = []
            if reply.plan.kind == "images" {
                for (i, image) in reply.plan.images.enumerated() {
                    items.append(.init(role: "image", index: i + 1, urls: image.urls))
                    if !image.live.isEmpty { items.append(.init(role: "live", index: i + 1, urls: image.live)) }
                }
            } else {
                items = reply.plan.parts.map { .init(role: $0.kind, index: 0, urls: $0.urls) }
            }
            guard !items.isEmpty else { message = "没找到能下的文件"; return }
            let task = DirectTask(id: UUID().uuidString, input: reply.input, plan: reply.plan, items: items)
            tasks.append(task)
            persist()
            message = nil
            for i in task.items.indices { launch(taskId: task.id, item: i) }
        } catch {
            message = "解析失败：\(error.localizedDescription)"
        }
    }

    private func launch(taskId: String, item: Int) {
        guard let t = tasks.firstIndex(where: { $0.id == taskId }) else { return }
        let entry = tasks[t].items[item]
        // 最多试 4 个地址（12-06：抖音给了 38 个，手机一个个下完又失败，进度看着一直在转圈），都不行就交给网站下
        guard entry.attempt < min(entry.urls.count, 4), let url = URL(string: entry.urls[entry.attempt]) else {
            tasks[t].items[item].failed = true
            persist()
            checkDone(taskId)
            return
        }
        var request = URLRequest(url: url)
        for (key, value) in tasks[t].plan.headers { request.setValue(value, forHTTPHeaderField: key) }
        let download = session.downloadTask(with: request)
        download.taskDescription = "\(taskId)|\(item)"
        download.resume()
    }

    // ---------- 后台下载回调（DirectDelegate 转过来） ----------
    func progress(_ desc: String, written: Int64, total: Int64) {
        guard let (t, i) = locate(desc) else { return }
        tasks[t].items[i].bytes = written
        if total > 0 { tasks[t].items[i].total = total }
    }

    // 手机下失败了：把原因报给网站记进日志（12-06：Mac 上同样的地址都能下，手机上每个都失败，要看手机这边的原因）
    func logFailure(_ desc: String, url: String?, code: Int, type: String, size: Int64, error: String?) {
        guard let syncer, let (t, i) = locate(desc) else { return }
        let task = tasks[t]
        let body: [String: Any] = ["platform": task.plan.platform ?? "", "id": task.plan.id ?? "", "attempt": task.items[i].attempt,
                                   "host": url.flatMap { URL(string: $0)?.host } ?? "", "code": code, "type": type, "size": size, "error": error ?? ""]
        var request = URLRequest(url: syncer.baseURL.appendingPathComponent("api/phone-log"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("1", forHTTPHeaderField: "X-Video-Grab")
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        Task { _ = try? await URLSession.shared.data(for: request) }
    }

    // giveUp：换地址也没用的错（后台下载收到 206 存不下来，-3000），直接交给网站下
    func finished(_ desc: String, file: URL?, ok: Bool, giveUp: Bool = false) {
        guard let (t, i) = locate(desc), tasks[t].items[i].file == nil, !tasks[t].items[i].failed else { if let file { try? FileManager.default.removeItem(at: file) }; return }
        let taskId = tasks[t].id
        if ok, let file {
            tasks[t].items[i].file = file.lastPathComponent
            persist()
            checkDone(taskId)
        } else {
            if let file { try? FileManager.default.removeItem(at: file) }
            tasks[t].items[i].attempt = giveUp ? tasks[t].items[i].urls.count : tasks[t].items[i].attempt + 1
            tasks[t].items[i].bytes = 0
            persist()
            launch(taskId: taskId, item: i)   // 换下一个地址；都不行会标失败
        }
    }

    private func locate(_ desc: String) -> (Int, Int)? {
        let bits = desc.split(separator: "|")
        guard bits.count == 2, let i = Int(bits[1]), let t = tasks.firstIndex(where: { $0.id == bits[0] }), tasks[t].items.indices.contains(i) else { return nil }
        return (t, i)
    }

    // 所有文件都有结果了：合成、存相册、记录
    private func checkDone(_ taskId: String) {
        guard let t = tasks.firstIndex(where: { $0.id == taskId }) else { return }
        let task = tasks[t]
        guard !task.finishing, task.items.allSatisfy({ $0.file != nil || $0.failed }) else { return }
        tasks[t].finishing = true
        Task { await finish(task) }
    }

    private func finish(_ task: DirectTask) async {
        let files = task.items.map { $0.file.map { root.appendingPathComponent($0) } }
        defer {
            for file in files.compactMap({ $0 }) { try? FileManager.default.removeItem(at: file) }
            tasks.removeAll { $0.id == task.id }
            persist()
            backgroundDone?(); backgroundDone = nil
        }
        // 视频必须的部分没下下来、或者图一张都没有：交给 Mac 下
        let essentialFailed = task.plan.kind == "images" ? !task.items.contains { $0.role == "image" && $0.file != nil }
                                                         : task.items.contains { $0.failed }
        if essentialFailed { await fallback(task, reason: "手机下不动，改由网站下好再存"); return }
        do {
            let status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
            guard status == .authorized || status == .limited else { throw SyncError.photos }
            var size: Int64 = 0
            var meta: [String: Any] = [:]
            if task.plan.kind == "images" {
                var count = 0
                for (item, file) in zip(task.items, files) {
                    guard let file else { continue }
                    size += fileSize(file)
                    if item.role == "image" {
                        let typed = try retype(file, as: imageExt(file))
                        try await saveToPhotos(typed, video: false)
                        count += 1
                    } else {
                        try await saveToPhotos(try retype(file, as: "mp4"), video: true)
                    }
                }
                meta["count"] = count
            } else {
                let video: URL
                if task.items.count == 2, let v = files[0], let a = files[1] {
                    video = try await merge(video: v, audio: a, id: task.id)
                } else if let only = files.first ?? nil {
                    video = try retype(only, as: "mp4")
                } else { throw SyncError.server("没有视频文件") }
                defer { try? FileManager.default.removeItem(at: video) }
                size = fileSize(video)
                let asset = AVURLAsset(url: video)
                if let track = try? await asset.loadTracks(withMediaType: .video).first,
                   let natural = try? await track.load(.naturalSize), let transform = try? await track.load(.preferredTransform) {
                    let rect = CGRect(origin: .zero, size: natural).applying(transform)
                    meta["width"] = Int(abs(rect.width)); meta["height"] = Int(abs(rect.height))
                }
                if let duration = try? await asset.load(.duration) { meta["duration"] = CMTimeGetSeconds(duration) }
                try await saveToPhotos(video, video: true)
            }
            await report(task, size: size, meta: meta)
            syncer?.flashMessage("已存进相册：\(task.plan.title ?? "视频")")
        } catch {
            message = "存进相册没成功：\(error.localizedDescription)"
        }
    }

    // 手机下不动：交给网站（Mac）下，下好后 App 的自动存相册会接上
    private func fallback(_ task: DirectTask, reason: String) async {
        guard let syncer else { return }
        var request = URLRequest(url: syncer.baseURL.appendingPathComponent("api/jobs"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("1", forHTTPHeaderField: "X-Video-Grab")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["text": task.input])
        _ = try? await URLSession.shared.data(for: request)
        syncer.flashMessage(reason)
        syncer.reloadWeb()
    }

    private func report(_ task: DirectTask, size: Int64, meta: [String: Any]) async {
        guard let syncer else { return }
        var body: [String: Any] = ["input": task.input, "kind": task.plan.kind, "size": size, "meta": meta]
        body["platform"] = task.plan.platform; body["sourceId"] = task.plan.id
        body["title"] = task.plan.title; body["author"] = task.plan.author
        body["cover"] = task.plan.cover; body["referer"] = task.plan.referer
        var request = URLRequest(url: syncer.baseURL.appendingPathComponent("api/phone-done"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("1", forHTTPHeaderField: "X-Video-Grab")
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        _ = try? await URLSession.shared.data(for: request)
        syncer.reloadWeb()
    }

    // B 站：画面和声音原样拼进一个 mp4（不重新编码）
    private func merge(video: URL, audio: URL, id: String) async throws -> URL {
        let v = try retype(video, as: "mp4"), a = try retype(audio, as: "m4a")
        let composition = AVMutableComposition()
        let videoAsset = AVURLAsset(url: v), audioAsset = AVURLAsset(url: a)
        guard let vt = try await videoAsset.loadTracks(withMediaType: .video).first else { throw SyncError.server("画面读不出来") }
        let duration = try await videoAsset.load(.duration)
        let cv = composition.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid)
        try cv?.insertTimeRange(CMTimeRange(start: .zero, duration: duration), of: vt, at: .zero)
        cv?.preferredTransform = try await vt.load(.preferredTransform)
        if let at = try await audioAsset.loadTracks(withMediaType: .audio).first {
            let audioDuration = try await audioAsset.load(.duration)
            let ca = composition.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid)
            try ca?.insertTimeRange(CMTimeRange(start: .zero, duration: CMTimeMinimum(duration, audioDuration)), of: at, at: .zero)
        }
        let out = root.appendingPathComponent("\(id)-merged.mp4")
        try? FileManager.default.removeItem(at: out)
        guard let export = AVAssetExportSession(asset: composition, presetName: AVAssetExportPresetPassthrough) else { throw SyncError.server("合成不了") }
        export.outputURL = out
        export.outputFileType = .mp4
        await export.export()
        try? FileManager.default.removeItem(at: v); try? FileManager.default.removeItem(at: a)
        guard export.status == .completed else { throw SyncError.server("画面和声音合成失败：\(export.error?.localizedDescription ?? "")") }
        return out
    }

    private func saveToPhotos(_ file: URL, video: Bool) async throws {
        defer { try? FileManager.default.removeItem(at: file) }
        try await PHPhotoLibrary.shared().performChanges {
            let request = PHAssetCreationRequest.forAsset()
            request.addResource(with: video ? .video : .photo, fileURL: file, options: nil)
        }
    }

    // 相册靠扩展名认格式
    private func retype(_ file: URL, as ext: String) throws -> URL {
        let target = file.deletingPathExtension().appendingPathExtension(ext)
        if target == file { return file }
        try? FileManager.default.removeItem(at: target)
        try FileManager.default.moveItem(at: file, to: target)
        return target
    }

    private func imageExt(_ file: URL) -> String {
        guard let handle = try? FileHandle(forReadingFrom: file), let head = try? handle.read(upToCount: 16) else { return "jpg" }
        try? handle.close()
        let b = [UInt8](head)
        if b.count >= 4, b[0] == 0x89, b[1] == 0x50 { return "png" }
        if b.count >= 12, b[0] == 0x52, b[1] == 0x49, b[8] == 0x57, b[9] == 0x45 { return "webp" }
        if b.count >= 4, b[0] == 0x47, b[1] == 0x49 { return "gif" }
        if b.count >= 12, String(bytes: b[4..<12], encoding: .ascii)?.hasPrefix("ftyphei") == true || String(bytes: b[4..<12], encoding: .ascii)?.hasPrefix("ftypmif1") == true { return "heic" }
        return "jpg"
    }

    private func fileSize(_ file: URL) -> Int64 { (try? FileManager.default.attributesOfItem(atPath: file.path)[.size] as? Int64) ?? 0 }

    private func persist() {
        if let data = try? JSONEncoder().encode(tasks) { UserDefaults.standard.set(data, forKey: "directTasks") }
    }
}

// 后台下载的回调在别的线程：先把文件挪走（回调结束系统就删临时文件），再交回主线程
final class DirectDelegate: NSObject, URLSessionDownloadDelegate {
    static let shared = DirectDelegate()

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        guard let desc = downloadTask.taskDescription else { return }
        let http = downloadTask.response as? HTTPURLResponse
        let code = http?.statusCode ?? 0
        let type = http?.value(forHTTPHeaderField: "Content-Type") ?? ""
        let size = (try? FileManager.default.attributesOfItem(atPath: location.path)[.size] as? Int64) ?? 0
        let ok = (code == 200 || code == 206) && !type.contains("text/html") && !type.contains("application/json") && size > 64
        var kept: URL?
        var moveError: String?
        if ok {
            let target = directDestination(for: desc)
            do { try FileManager.default.moveItem(at: location, to: target); kept = target } catch { moveError = "挪文件失败：\(error.localizedDescription)" }
        }
        let good = ok && kept != nil
        let url = downloadTask.originalRequest?.url?.absoluteString
        Task { @MainActor in
            if !good { DirectDownloads.shared.logFailure(desc, url: url, code: code, type: type, size: size, error: moveError) }
            DirectDownloads.shared.finished(desc, file: kept, ok: good)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let error, let desc = task.taskDescription else { return }
        let code = (task.response as? HTTPURLResponse)?.statusCode ?? 0
        let url = task.originalRequest?.url?.absoluteString
        let text = "\((error as NSError).domain) \((error as NSError).code) \(error.localizedDescription)"
        let got = task.countOfBytesReceived
        Task { @MainActor in
            DirectDownloads.shared.logFailure(desc, url: url, code: code, type: "", size: got, error: text)
            DirectDownloads.shared.finished(desc, file: nil, ok: false, giveUp: (error as NSError).code == NSURLErrorCannotCreateFile)
        }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        guard let desc = downloadTask.taskDescription else { return }
        Task { @MainActor in DirectDownloads.shared.progress(desc, written: totalBytesWritten, total: totalBytesExpectedToWrite) }
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        Task { @MainActor in DirectDownloads.shared.backgroundDone?(); DirectDownloads.shared.backgroundDone = nil }
    }
}
