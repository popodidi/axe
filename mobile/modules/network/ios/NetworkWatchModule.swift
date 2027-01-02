import ExpoModulesCore
import Network

public class NetworkWatchModule: Module {
  private var monitor: NWPathMonitor?
  private let queue = DispatchQueue(label: "io.axeos.network.watch")
  private var lastKey: String?
  private var lastMetered: Bool = true

  public func definition() -> ModuleDefinition {
    Name("NetworkWatch")
    Events("onNetworkChange")

    Function("isMetered") { () -> Bool in
      if let path = self.monitor?.currentPath {
        return Self.isPathMetered(path)
      }
      return self.lastMetered
    }

    OnStartObserving {
      self.start()
    }

    OnStopObserving {
      self.stop()
    }

    OnDestroy {
      self.stop()
    }
  }

  private static func isPathMetered(_ path: NWPath) -> Bool {
    if path.status != .satisfied { return true }
    if path.isExpensive || path.isConstrained || path.usesInterfaceType(.cellular) { return true }
    return false
  }

  private func start() {
    guard monitor == nil else { return }
    lastKey = nil
    let m = NWPathMonitor()
    m.pathUpdateHandler = { [weak self] path in
      guard let self else { return }
      let metered = Self.isPathMetered(path)
      self.lastMetered = metered
      let ifaces = [
        path.usesInterfaceType(.wifi) ? "w" : "",
        path.usesInterfaceType(.cellular) ? "c" : "",
        path.usesInterfaceType(.wiredEthernet) ? "e" : "",
        path.usesInterfaceType(.other) ? "o" : "",
      ].joined()
      let key = "\(path.status):\(ifaces):\(metered)"
      if let prev = self.lastKey, prev != key, path.status == .satisfied {
        self.sendEvent("onNetworkChange", ["metered": metered])
      }
      self.lastKey = key
    }
    m.start(queue: queue)
    monitor = m
  }

  private func stop() {
    monitor?.cancel()
    monitor = nil
    lastKey = nil
  }
}
