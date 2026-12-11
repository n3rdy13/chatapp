import CoreBluetooth
import Foundation

/// Sends commands by broadcasting them for a short burst, like NanaGoo does.
final class Broadcaster: NSObject, ObservableObject, CBPeripheralManagerDelegate {
    @Published private(set) var isReady = false
    @Published private(set) var statusText = "Starting Bluetooth…"
    @Published private(set) var lastSent: String = "—"
    /// Last frequency sent (0 = stopped). -1 for a hand-entered command.
    @Published private(set) var lastFrequency = 0

    /// Seconds each command is broadcast. NanaGoo uses about 1 second.
    var burstSeconds: Double {
        get { UserDefaults.standard.object(forKey: "burstSeconds") as? Double ?? 1.2 }
        set { UserDefaults.standard.set(newValue, forKey: "burstSeconds") }
    }

    private var manager: CBPeripheralManager!
    private var stopWork: DispatchWorkItem?
    private var pending: (payload: [UInt8], label: String, frequency: Int)?

    override init() {
        super.init()
        manager = CBPeripheralManager(delegate: self, queue: .main)
    }

    func send(frequency: Int, label: String) {
        send(payload: DeviceProtocol.payload(for: frequency), label: label, frequency: frequency)
    }

    func send(payload: [UInt8], label: String, frequency: Int = -1) {
        guard isReady else {
            pending = (payload, label, frequency)
            return
        }
        lastFrequency = frequency
        stopWork?.cancel()
        if manager.isAdvertising { manager.stopAdvertising() }

        let uuids = DeviceProtocol.uuidStrings(payload: payload).map { CBUUID(string: $0) }
        manager.startAdvertising([CBAdvertisementDataServiceUUIDsKey: uuids])
        lastSent = label

        let work = DispatchWorkItem { [weak self] in self?.manager.stopAdvertising() }
        stopWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + burstSeconds, execute: work)
    }

    func peripheralManagerDidUpdateState(_ peripheral: CBPeripheralManager) {
        switch peripheral.state {
        case .poweredOn:
            isReady = true
            statusText = "Ready"
            if let p = pending {
                pending = nil
                send(payload: p.payload, label: p.label, frequency: p.frequency)
            }
        case .poweredOff:
            isReady = false
            statusText = "Bluetooth is off"
        case .unauthorized:
            isReady = false
            statusText = "Bluetooth permission denied (Settings › Pulse Remote)"
        case .unsupported:
            isReady = false
            statusText = "Bluetooth broadcasting not supported"
        default:
            isReady = false
            statusText = "Waiting for Bluetooth…"
        }
    }

    func peripheralManagerDidStartAdvertising(_ peripheral: CBPeripheralManager, error: Error?) {
        if let error { statusText = "Send failed: \(error.localizedDescription)" }
    }
}
