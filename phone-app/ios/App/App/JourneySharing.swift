import Capacitor
import CoreLocation
import UIKit

/// Sends the phone's location to the server while the helper is on their way, also with the phone locked or
/// Waze open. It talks to the server itself, because iOS stops the page while the app is in the background.
final class JourneySharing: NSObject, CLLocationManagerDelegate {
    private static let interval: TimeInterval = 10
    /// In case nobody ever says that it is over. Opening the app starts it again.
    private static let longestJourney: TimeInterval = 2 * 60 * 60

    private let manager = CLLocationManager()
    /// iOS reports nothing new for a phone that lies still. Then this one asks, or nobody would know that the
    /// helper stays with the caller, which is how the server sees that they have arrived.
    private let asker = CLLocationManager()
    private var timer: Timer?
    private var locatedAt = Date.distantPast
    private var destination: URLRequest?
    private var session: AnyObject? // CLBackgroundActivitySession: without it recent iOS versions stop us after minutes
    private var endsAt = Date.distantPast
    private var sentAt = Date.distantPast
    private var isSending = false

    override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyBest
        manager.distanceFilter = kCLDistanceFilterNone
        manager.activityType = .otherNavigation
        manager.pausesLocationUpdatesAutomatically = false
        manager.showsBackgroundLocationIndicator = true
        asker.delegate = self
        asker.desiredAccuracy = kCLLocationAccuracyBest
    }

    /// Must be called with the app on the screen: iOS does not let it start in the background.
    func start(url: URL, token: String) {
        var request = URLRequest(url: url, timeoutInterval: 20)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        destination = request
        endsAt = Date().addingTimeInterval(Self.longestJourney)

        if manager.authorizationStatus == .notDetermined { manager.requestWhenInUseAuthorization() }
        manager.allowsBackgroundLocationUpdates = true
        if #available(iOS 17.0, *) {
            (session as? CLBackgroundActivitySession)?.invalidate()
            session = CLBackgroundActivitySession()
        }
        manager.startUpdatingLocation()
        asker.allowsBackgroundLocationUpdates = true
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: Self.interval / 2, repeats: true) { [weak self] _ in self?.askWhenStill() }
    }

    private func askWhenStill() {
        if Date() > endsAt { return stop() }
        if Date().timeIntervalSince(locatedAt) >= Self.interval / 2 { asker.requestLocation() }
    }

    func stop() {
        timer?.invalidate()
        timer = nil
        manager.stopUpdatingLocation()
        asker.stopUpdatingLocation()
        asker.allowsBackgroundLocationUpdates = false
        manager.allowsBackgroundLocationUpdates = false
        if #available(iOS 17.0, *) { (session as? CLBackgroundActivitySession)?.invalidate() }
        session = nil
        destination = nil
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard destination != nil else { return }
        if Date() > endsAt { return stop() }
        guard let location = locations.last, location.horizontalAccuracy >= 0,
              -location.timestamp.timeIntervalSinceNow < Self.interval else { return } // the first can be an old one
        locatedAt = Date()
        guard !isSending, Date().timeIntervalSince(sentAt) >= Self.interval else { return }
        send(location)
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        CAPLog.print("Location failed: \(error.localizedDescription)") // iOS keeps trying
    }

    private struct Answer: Decodable { let isComing: Bool }

    private func send(_ location: CLLocation) {
        guard var request = destination else { return }
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["location": [
            "lat": location.coordinate.latitude,
            "lng": location.coordinate.longitude,
            "accuracy": location.horizontalAccuracy
        ]])
        isSending = true
        sentAt = Date()
        URLSession.shared.dataTask(with: request) { [weak self] data, response, _ in
            let status = (response as? HTTPURLResponse)?.statusCode
            let answer = data.flatMap { try? JSONDecoder().decode(Answer.self, from: $0) }
            DispatchQueue.main.async {
                self?.isSending = false
                // Without a connection the next location is tried. Logged out, or no longer on the way: stop.
                if status == 401 || answer?.isComing == false { self?.stop() }
            }
        }.resume()
    }
}

/// What the page calls, see client/phone-app.js
@objc(JourneyLocationPlugin)
final class JourneyLocationPlugin: CAPInstancePlugin, CAPBridgedPlugin {
    let identifier = "JourneyLocationPlugin"
    let jsName = "JourneyLocation"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise)
    ]
    private lazy var sharing = JourneySharing()

    @objc func start(_ call: CAPPluginCall) {
        guard let url = call.getString("url").flatMap({ URL(string: $0) }),
              url.host == bridge?.config.serverURL.host, // the login goes only to our own server
              let token = call.getString("token") else { return call.reject("Not a valid address or login") }
        DispatchQueue.main.async {
            guard UIApplication.shared.applicationState != .background else { return call.reject("The app is in the background") }
            self.sharing.start(url: url, token: token)
            call.resolve()
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.sharing.stop()
            call.resolve()
        }
    }
}
