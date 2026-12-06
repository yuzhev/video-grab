// 本人 2026-12-05：「这个页面怎么什么也看不到，把网站页面做进去。然后以后更新的话能不能在 app 里面做一个按钮直接更？」
// - 整个界面就是视频下载网站（登录也在网页上做）。自动存相册在底下照常跑，进度用底部一个小条显示。
// - 网页知道自己在 App 里（window.__videoGrabApp）：不显示「存到相册」「下载文件」，改成每条标「已存进相册 / 等着存」。
// - 有新版本时底部条提示，点一下下载新安装包、弹出分享面板，选「全能签」签名安装。
import SwiftUI
import UIKit
import WebKit

struct ContentView: View {
    @EnvironmentObject var syncer: Syncer
    @EnvironmentObject var direct: DirectDownloads
    @State private var shareURL: URL?

    var body: some View {
        WebView()
            .ignoresSafeArea(edges: .bottom)
            .background(Color(red: 11 / 255, green: 12 / 255, blue: 16 / 255).ignoresSafeArea())
            .safeAreaInset(edge: .bottom) { statusBar }
            .confirmationDialog("网站上已经有 \(syncer.pendingExisting ?? 0) 条下好的", isPresented: Binding(get: { syncer.pendingExisting != nil }, set: { _ in }), titleVisibility: .visible) {
                Button("全部存进相册") { Task { await syncer.decideExisting(saveThem: true) } }
                Button("不存，只存以后新下的") { Task { await syncer.decideExisting(saveThem: false) } }
            } message: {
                Text("以前在网页上已经手动存过的话，选「不存」免得重复。")
            }
            .sheet(item: $shareURL) { url in ShareSheet(url: url) }
            .preferredColorScheme(.dark)
    }

    // 底部小条：正在存、出错、有新版本时才出现
    @ViewBuilder private var statusBar: some View {
        let update = syncer.update
        if syncer.busy || syncer.error != nil || update != nil || syncer.flash != nil || direct.summary != nil || direct.message != nil {
            VStack(spacing: 6) {
                if let text = direct.summary ?? direct.message {
                    HStack(spacing: 10) {
                        if direct.summary != nil || text.hasPrefix("正在") { ProgressView().controlSize(.small) }
                        else { Image(systemName: "exclamationmark.circle.fill").foregroundStyle(.orange) }
                        Text(text).font(.footnote).lineLimit(2)
                        Spacer(minLength: 0)
                        if direct.summary == nil && !text.hasPrefix("正在") { Button("好") { direct.message = nil }.font(.footnote.bold()) }
                        if direct.summary != nil { Button("取消") { Task { await direct.cancelAll() } }.font(.footnote.bold()) }
                    }
                }
                if syncer.busy || syncer.error != nil || syncer.flash != nil {
                    HStack(spacing: 10) {
                        if syncer.busy { ProgressView().controlSize(.small) }
                        else { Image(systemName: syncer.error == nil ? "checkmark.circle.fill" : "exclamationmark.circle.fill").foregroundStyle(syncer.error == nil ? .green : .orange) }
                        Text(syncer.error ?? (syncer.busy ? syncer.line : (syncer.flash ?? "")))
                            .font(.footnote).lineLimit(2)
                        Spacer(minLength: 0)
                        if syncer.error != nil { Button("重试") { Task { await syncer.sync() } }.font(.footnote.bold()) }
                    }
                }
                if let update {
                    HStack(spacing: 10) {
                        Image(systemName: "arrow.down.app.fill").foregroundStyle(.blue)
                        Text(syncer.updating ? "正在下载新版本…" : "有新版本（第 \(update.build) 版）").font(.footnote)
                        Spacer(minLength: 0)
                        Button(syncer.updating ? "…" : "更新") {
                            Task { if let file = await syncer.downloadUpdate() { shareURL = file } }
                        }
                        .font(.footnote.bold()).disabled(syncer.updating)
                    }
                }
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
            .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 14))
            .padding(.horizontal, 12).padding(.bottom, 6)
        }
    }
}

extension URL: @retroactive Identifiable { public var id: String { absoluteString } }

// 分享面板：选「全能签」打开安装包
struct ShareSheet: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

struct WebView: UIViewRepresentable {
    @EnvironmentObject var syncer: Syncer

    func makeCoordinator() -> Coordinator { Coordinator(syncer: syncer) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0"
        // 让网页知道自己在 App 里
        config.userContentController.addUserScript(WKUserScript(
            source: "window.__videoGrabApp = { build: \(Int(build) ?? 0) }; window.__appSaved = window.__appSaved || [];",
            injectionTime: .atDocumentStart, forMainFrameOnly: true))
        config.userContentController.add(context.coordinator, name: "videoGrab")
        let web = WKWebView(frame: .zero, configuration: config)
        web.isOpaque = false
        web.backgroundColor = .clear
        web.scrollView.backgroundColor = .clear
        web.allowsBackForwardNavigationGestures = true
        web.navigationDelegate = context.coordinator
        web.uiDelegate = context.coordinator
        let refresh = UIRefreshControl()
        refresh.addTarget(context.coordinator, action: #selector(Coordinator.pull(_:)), for: .valueChanged)
        web.scrollView.refreshControl = refresh
        context.coordinator.web = web
        syncer.web = web
        Task { @MainActor in
            await syncer.copyCookiesToWeb()
            web.load(URLRequest(url: syncer.baseURL))
        }
        return web
    }

    func updateUIView(_ web: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
        let syncer: Syncer
        weak var web: WKWebView?
        init(syncer: Syncer) { self.syncer = syncer }

        // 网页叫 App 做事：现在存一遍
        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let body = message.body as? [String: Any], let action = body["action"] as? String else { return }
            Task { @MainActor in
                if action == "sync" { await syncer.sync() }
                if action == "wifiOnly", let on = body["on"] as? Bool { syncer.wifiOnly = on; syncer.pushSavedToWeb(); if !on { await syncer.sync() } }
                if action == "download", let text = body["text"] as? String { await DirectDownloads.shared.start(text: text) }
            }
        }

        @objc func pull(_ control: UIRefreshControl) {
            web?.reload()
            Task { @MainActor in
                await syncer.sync()
                control.endRefreshing()
            }
        }

        // 网页加载完：登录状态同步给 App 自己用，把存过的告诉网页，顺便存一遍
        func webView(_ web: WKWebView, didFinish navigation: WKNavigation!) {
            Task { @MainActor in
                await syncer.copyCookiesFromWeb()
                syncer.pushSavedToWeb()
                await syncer.sync()
            }
        }

        // 网页的 alert / confirm：内嵌网页要 App 自己弹，不弹就等于直接点了取消（12-05 本人点「接着来」没反应）
        private func present(_ alert: UIAlertController) {
            let root = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow?.rootViewController }.first
            var top = root
            while let next = top?.presentedViewController { top = next }
            top?.present(alert, animated: true)
        }
        func webView(_ web: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "好", style: .default) { _ in completionHandler() })
            present(alert)
        }
        func webView(_ web: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(false) })
            alert.addAction(UIAlertAction(title: "好", style: .default) { _ in completionHandler(true) })
            present(alert)
        }
        func webView(_ web: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
            let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
            alert.addTextField { $0.text = defaultText }
            alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(nil) })
            alert.addAction(UIAlertAction(title: "好", style: .default) { _ in completionHandler(alert.textFields?.first?.text) })
            present(alert)
        }

        // 不是这个网站的链接用 Safari 打开
        func webView(_ web: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            if let url = action.request.url, let host = url.host, host != syncer.baseURL.host, action.navigationType == .linkActivated {
                UIApplication.shared.open(url)
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }
    }
}
