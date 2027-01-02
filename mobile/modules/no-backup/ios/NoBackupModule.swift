import ExpoModulesCore
import Foundation

public class NoBackupModule: Module {
  public func definition() -> ModuleDefinition {
    Name("NoBackup")

    Function("excludeFromBackup") { (path: String) -> Bool in
      let clean = path.hasPrefix("file://") ? (URL(string: path)?.path ?? path) : path
      var url = URL(fileURLWithPath: clean)
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      do {
        try url.setResourceValues(values)
        return true
      } catch {
        return false
      }
    }
  }
}
