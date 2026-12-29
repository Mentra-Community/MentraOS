import Foundation

/// One H.264 access unit as the glasses sent it: Annex B, never decoded on the phone.
struct EncodedAccessUnit {
    let annexB: Data
    let isKeyFrame: Bool
    let width: Int32
    let height: Int32
}
