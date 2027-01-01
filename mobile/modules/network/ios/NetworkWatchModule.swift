import ExpoModulesCore
import Network

public class NetworkWatchModule: Module {
  private var monitor: NWPathMonitor?
  private let queue = DispatchQueue(label: "io.axeos.network.watch")
  private var lastKey: String?

  public func definition() -> ModuleDefinition {
    Name("NetworkWatch")
    Events("onNetworkChange")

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

  private func start() {
    guard monitor == nil else { return }
    lastKey = nil
    let m = NWPathMonitor()
    m.pathUpdateHandler = { [weak self] path in
      guard let self else { return }
      let ifaces = [
        path.usesInterfaceType(.wifi) ? "w" : "",
        path.usesInterfaceType(.cellular) ? "c" : "",
        path.usesInterfaceType(.wiredEthernet) ? "e" : "",
        path.usesInterfaceType(.other) ? "o" : "",
      ].joined()
      let key = "\(path.status):\(ifaces)"
      if let prev = self.lastKey, prev != key, path.status == .satisfied {
        self.sendEvent("onNetworkChange", [:])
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
