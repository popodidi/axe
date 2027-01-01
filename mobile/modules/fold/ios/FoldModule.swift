import ExpoModulesCore

public class FoldModule: Module {
  public func definition() -> ModuleDefinition {
    Name("Fold")
    View(FoldView.self) { Events("onFold") }
  }
}

final class FoldView: ExpoView {
  let onFold = EventDispatcher()
  private var last = CGRect.zero

  override func layoutSubviews() {
    super.layoutSubviews()
    #if compiler(>=6.4)
    if #available(iOS 27.1, *), let window {
      // Reading during layout lets UIKit invalidate this view when the division moves.
      let frame = window.reservedRegions(kind: .division).first?.frame ?? .zero
      if frame == last { return }
      last = frame
      onFold(["x": frame.minX, "y": frame.minY, "width": frame.width, "height": frame.height])
    }
    #endif
  }
}
