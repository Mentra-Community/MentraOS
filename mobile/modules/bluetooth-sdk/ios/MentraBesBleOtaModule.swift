import ExpoModulesCore
import Foundation

/// Expo surface for checking a Mentra Live 2 BES firmware image before it is sent, the iOS twin
/// of MentraBesBleOtaModule.kt. The image goes to the BES through the glasses transport
/// (`transportSendFile` to `bes-updater`), whose `BesUpdateFileLink` sends and applies it.
public class MentraBesBleOtaModule: Module {
    public func definition() -> ModuleDefinition {
        Name("MentraBesBleOta")

        AsyncFunction("validateImage") { (filePath: String) -> [String: Any] in
            let image = try BesBleOtaImage.read(filePath)
            return ["size": image.count, "crc32": String(format: "%08x", BesBleOtaProtocol.crc(image))]
        }
    }
}
