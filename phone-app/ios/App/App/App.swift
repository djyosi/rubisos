import SwiftUI
import Capacitor

@main
struct CapacitorApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) var appDelegate

    var body: some Scene {
        WindowGroup {
            CapacitorView()
                .ignoresSafeArea(.container, edges: [.horizontal, .bottom]) // at the top is the clock
                .ignoresSafeArea(.keyboard)
                .background(Color(red: 26 / 255, green: 26 / 255, blue: 46 / 255).ignoresSafeArea())
                .preferredColorScheme(.dark) // so that the clock is white
                .onOpenURL { url in
                    SceneDelegateProxy.shared.handle(openURL: url)
                }
                .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
                    SceneDelegateProxy.shared.handle(userActivity: activity)
                }
        }
    }
}
