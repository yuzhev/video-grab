import BackgroundTasks
import SwiftUI
import UIKit

// 系统在后台替我们下完文件后会叫醒 App：把「做完了」的回调交给 DirectDownloads
final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, handleEventsForBackgroundURLSession identifier: String, completionHandler: @escaping () -> Void) {
        Task { @MainActor in DirectDownloads.shared.backgroundDone = completionHandler }
    }
}

@main
struct VideoGrabApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var syncer = Syncer()
    @Environment(\.scenePhase) private var phase

    init() {
        // 系统偶尔在后台唤醒（什么时候由 iOS 决定，一般一天几次）：顺手把新下好的存进相册
        BGTaskScheduler.shared.register(forTaskWithIdentifier: VideoGrabApp.refreshID, using: nil) { task in
            VideoGrabApp.schedule()
            let work = Task { @MainActor in
                let syncer = Syncer()
                await syncer.sync(deadline: Date().addingTimeInterval(25))
                task.setTaskCompleted(success: syncer.error == nil)
            }
            task.expirationHandler = { work.cancel() }
        }
    }

    static let refreshID = "com.example.videograb.refresh"
    static func schedule() {
        let request = BGAppRefreshTaskRequest(identifier: refreshID)
        request.earliestBeginDate = Date().addingTimeInterval(15 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environmentObject(syncer)
                .environmentObject(DirectDownloads.shared)
                .onAppear { DirectDownloads.shared.syncer = syncer; syncer.startNetworkWatch() }
        }
        .onChange(of: phase) { newPhase in
            // 一打开就存
            if newPhase == .active { syncer.startTimer(); Task { await syncer.sync() }; Task { await DirectDownloads.shared.recheck() } }
            if newPhase == .background { syncer.stopTimer(); VideoGrabApp.schedule() }
        }
    }
}
