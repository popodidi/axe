import ExpoModulesCore
import UIKit

public class SendCommandModule: Module {
  public func definition() -> ModuleDefinition {
    Name("SendCommand")

    View(SendCommandView.self) {
      Events("onSendCommand")
      Prop("title") { (view: SendCommandView, title: String) in view.commandTitle = title }
    }
  }
}

final class SendCommandView: ExpoView {
  let onSendCommand = EventDispatcher()
  var commandTitle = ""

  // Only the focused box is in the responder chain. Take the key even when
  // Send is off, so the text field does not put in a line break instead.
  override var keyCommands: [UIKeyCommand]? {
    let command = UIKeyCommand(input: "\r", modifierFlags: .command, action: #selector(submit))
    command.title = commandTitle
    command.discoverabilityTitle = commandTitle
    command.wantsPriorityOverSystemBehavior = true
    if #available(iOS 26.0, *) { command.repeatBehavior = .nonRepeatable }
    return [command]
  }

  @objc private func submit() {
    guard let field = focusedField(in: self), field.markedTextRange == nil else { return }
    onSendCommand()
  }

  private func focusedField(in view: UIView) -> UITextView? {
    if view.isFirstResponder { return view as? UITextView }
    for child in view.subviews {
      if let field = focusedField(in: child) { return field }
    }
    return nil
  }
}
