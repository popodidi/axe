import ExpoModulesCore
import UIKit

public final class AttachModule: Module {
  public func definition() -> ModuleDefinition {
    Name("Attach")

    // Without one the system's camera page ends the app.
    AsyncFunction("hasCamera") { UIImagePickerController.isSourceTypeAvailable(.camera) }.runOnQueue(.main)

    View(PasteView.self) {
      Events("onPasted")
      Prop("longText") { (view: PasteView, characters: Int) in view.longText = characters }
    }
  }
}
