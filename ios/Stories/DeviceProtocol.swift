import Foundation

/// Builds the broadcast packets the device listens for.
///
/// The device never connects. The phone broadcasts a list of 13 fake
/// 16-bit "service UUIDs" that together carry 26 bytes:
///   bytes 0-7  : device ID (from the QR binding)
///   byte  8    : command (frequency number XOR 0x6E; 0 = stop)
///   bytes 9-10 : check bytes (affine in the command, derived from captures)
///   bytes 11-25: filler, each byte equals its own index
enum DeviceProtocol {
    /// The ID of the first device this app was built for.
    static let defaultHeader: [UInt8] = [0xF9, 0x08, 0x49, 0xC9, 0xC1, 0xA8, 0xC1, 0xD1]

    /// The ID of the device chosen in Settings › Devices.
    static var header: [UInt8] {
        if let hex = UserDefaults.standard.string(forKey: "activeDeviceHex"),
           let bytes = bytes(fromHex: hex) {
            return bytes
        }
        return defaultHeader
    }

    /// Check bytes for command 0 (Stop), captured.
    private static let baseCheck: (UInt8, UInt8) = (0xE7, 0xE1)

    /// How each command bit changes the check bytes. Bits 0-2 are confirmed
    /// by captures; bit 3 (frequencies 8-15) is calculated, not yet confirmed.
    private static let bitEffects: [(UInt8, UInt8, UInt8)] = [
        (0x01, 0x89, 0x11),
        (0x02, 0x12, 0x23),
        (0x04, 0x24, 0x46),
        (0x08, 0x48, 0x8C),
    ]

    /// Highest frequency the math can produce (bit 4+ is unknown).
    static let maxCalculated = 15
    /// Frequencies verified by captures or very safe (1-7).
    static let confirmedMax = 7

    /// Command bytes 8, 9, 10 for a frequency number (0 = stop).
    static func commandBytes(for frequency: Int) -> [UInt8] {
        let n = UInt8(clamping: frequency) & 0x0F
        var a = baseCheck.0
        var b = baseCheck.1
        for (bit, x, y) in bitEffects where n & bit != 0 {
            a ^= x
            b ^= y
        }
        return [0x6E ^ n, a, b]
    }

    /// Full 26-byte payload for a frequency.
    static func payload(for frequency: Int) -> [UInt8] {
        payload(commandBytes: commandBytes(for: frequency))
    }

    /// Full payload from raw command bytes (used for hand-entered captures).
    static func payload(commandBytes: [UInt8]) -> [UInt8] {
        var bytes = header + commandBytes
        while bytes.count < 26 { bytes.append(UInt8(bytes.count)) }
        return bytes
    }

    /// Payload as 13 four-digit hex UUID strings, in broadcast order.
    static func uuidStrings(payload: [UInt8]) -> [String] {
        stride(from: 0, to: payload.count, by: 2).map { i in
            let value = UInt16(payload[i]) | (UInt16(payload[i + 1]) << 8)
            return String(format: "%04X", value)
        }
    }

    /// Parses the 5th and 6th UUIDs as typed from nRF Connect
    /// (e.g. "E76E" and "0BE1") into command bytes 8, 9, 10.
    static func commandBytes(uuid5: String, uuid6: String) -> [UInt8]? {
        func parse(_ s: String) -> UInt16? {
            let cleaned = s.uppercased()
                .replacingOccurrences(of: "0X", with: "")
                .trimmingCharacters(in: .whitespaces)
            guard cleaned.count == 4 else { return nil }
            return UInt16(cleaned, radix: 16)
        }
        guard let u5 = parse(uuid5), let u6 = parse(uuid6) else { return nil }
        return [UInt8(u5 & 0xFF), UInt8(u5 >> 8), UInt8(u6 & 0xFF)]
    }

    /// Parses an 8-byte device ID typed as 16 hex digits.
    /// Spaces, colons and dashes are ignored ("F9 08 49 C9 C1 A8 C1 D1").
    static func bytes(fromHex text: String) -> [UInt8]? {
        let chars = Array(text.uppercased().filter { !" :-\n\t".contains($0) })
        guard chars.count == 16, chars.allSatisfy({ $0.isHexDigit }) else { return nil }
        var out: [UInt8] = []
        for i in stride(from: 0, to: 16, by: 2) {
            guard let b = UInt8(String(chars[i...i + 1]), radix: 16) else { return nil }
            out.append(b)
        }
        return out
    }

    static func hexString(_ bytes: [UInt8]) -> String {
        bytes.map { String(format: "%02X", $0) }.joined(separator: " ")
    }
}
