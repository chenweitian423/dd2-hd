import UIKit
import WebKit

/// WKWebView host for the Double Dragon II HD-2D web engine.
///
/// The engine itself is a self-contained web app (`web/index.html`): jsnes + a WebGL2 HD-2D
/// pipeline + WebAudio + touch controls. This controller only provides a stable loopback origin
/// (`http://127.0.0.1:18766`), full-screen landscape presentation and an edge-swipe shortcut that
/// toggles the in-page settings menu (iOS has no hardware back / menu button).
final class GameViewController: UIViewController {

    private static let preferredPort: UInt16 = 18766

    private var webView: WKWebView!
    private var server: LocalHTTPServer?
    private var gameURL: URL?
    private var loadRetries = 0

    // MARK: - Lifecycle

    override func loadView() {
        let root = UIView(frame: .zero)
        root.backgroundColor = .black
        view = root
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.isOpaque = false
        webView.backgroundColor = .black
        webView.scrollView.backgroundColor = .black
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.bounces = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = false
        if #available(iOS 16.4, *) {
            webView.isInspectable = true
        }
        view.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        self.webView = webView

        installEdgeGestures()
        startServerAndLoad()
    }

    deinit {
        server?.stop()
    }

    override var supportedInterfaceOrientations: UIInterfaceOrientationMask { .landscape }
    override var prefersStatusBarHidden: Bool { true }
    override var prefersHomeIndicatorAutoHidden: Bool { true }
    override var preferredStatusBarUpdateAnimation: UIStatusBarAnimation { .fade }

    // MARK: - Boot

    private func startServerAndLoad() {
        guard let webRoot = Bundle.main.url(forResource: "web", withExtension: nil) else {
            showFatal("Missing bundled web resources.")
            return
        }
        let server = LocalHTTPServer(webRoot: webRoot)
        do {
            let port = try server.start(preferredPort: Self.preferredPort)
            self.server = server
            NSLog("DD2HD: local server on 127.0.0.1:%d", port)
            guard let url = URL(string: "http://127.0.0.1:\(port)/index.html") else {
                showFatal("Bad local URL.")
                return
            }
            gameURL = url
            loadGame()
        } catch {
            showFatal("Local server failed: \(error)")
        }
    }

    private func loadGame() {
        guard let url = gameURL else { return }
        var request = URLRequest(url: url)
        request.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        webView.load(request)
    }

    private func scheduleReloadIfNeeded() {
        guard loadRetries < 5 else { return }
        loadRetries += 1
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in
            self?.loadGame()
        }
    }

    // MARK: - Edge swipe = in-page menu

    private func installEdgeGestures() {
        for edge in [UIRectEdge.left, UIRectEdge.right] {
            let recognizer = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(handleEdgePan(_:)))
            recognizer.edges = edge
            recognizer.cancelsTouchesInView = false
            recognizer.delegate = self
            webView.addGestureRecognizer(recognizer)
        }
    }

    @objc private func handleEdgePan(_ recognizer: UIScreenEdgePanGestureRecognizer) {
        guard recognizer.state == .ended else { return }
        webView.evaluateJavaScript("window.__dd2Back && window.__dd2Back()", completionHandler: nil)
    }

    private func showFatal(_ message: String) {
        let label = UILabel()
        label.text = message
        label.textColor = .white
        label.font = .monospacedSystemFont(ofSize: 13, weight: .regular)
        label.numberOfLines = 0
        label.textAlignment = .center
        label.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(label)
        NSLayoutConstraint.activate([
            label.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            label.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            label.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 24),
            label.trailingAnchor.constraint(lessThanOrEqualTo: view.trailingAnchor, constant: -24),
        ])
    }
}

// MARK: - WKNavigationDelegate

extension GameViewController: WKNavigationDelegate {
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loadRetries = 0
        NSLog("DD2HD: page load finished")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        NSLog("DD2HD: provisional navigation failed: %@", error.localizedDescription)
        scheduleReloadIfNeeded()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        NSLog("DD2HD: navigation failed: %@", error.localizedDescription)
        scheduleReloadIfNeeded()
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // The web content process can be reclaimed under memory pressure; boot the page again.
        NSLog("DD2HD: web content process terminated, reloading")
        loadGame()
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url, let scheme = url.scheme?.lowercased() else {
            decisionHandler(.allow)
            return
        }
        if scheme == "http", url.host == "127.0.0.1" {
            decisionHandler(.allow)
            return
        }
        if scheme == "about" || scheme == "data" || scheme == "blob" {
            decisionHandler(.allow)
            return
        }
        if scheme == "http" || scheme == "https" {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
        decisionHandler(.cancel)
    }
}

// MARK: - WKUIDelegate

extension GameViewController: WKUIDelegate {
    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        present(alert, animated: true)
    }
}

// MARK: - UIGestureRecognizerDelegate

extension GameViewController: UIGestureRecognizerDelegate {
    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        // Upper part of the screen only, leaving the D-pad and A/B buttons untouched.
        let point = touch.location(in: view)
        return point.y < view.bounds.height * 0.62
    }
}
