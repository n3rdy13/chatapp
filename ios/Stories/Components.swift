import SwiftUI

extension View {
    /// Keeps a Stop button pinned to the bottom of the screen.
    func withStopBar() -> some View {
        safeAreaInset(edge: .bottom, spacing: 0) { StopBar() }
    }
}

struct StopBar: View {
    @EnvironmentObject var remote: Remote
    @EnvironmentObject var player: PatternPlayer

    private var nowRunning: String {
        if let name = player.playingName {
            return player.currentLevel == 0 ? "\(name) · pause" : "\(name) · level \(player.currentLevel)"
        }
        if let level = remote.manualLevel { return "Level \(level)" }
        return "Running"
    }

    var body: some View {
        VStack(spacing: 6) {
            if let since = remote.runningSince {
                HStack(spacing: 8) {
                    Circle().fill(Color.pink).frame(width: 8, height: 8)
                    Text(nowRunning).fontWeight(.semibold)
                    Spacer()
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        Text(clockString(Int(context.date.timeIntervalSince(since))))
                            .monospacedDigit()
                            .foregroundStyle(.secondary)
                    }
                }
                .font(.footnote)
            }
            Button {
                remote.stop()
            } label: {
                Label("STOP", systemImage: "stop.fill")
                    .font(.system(size: 22, weight: .heavy, design: .rounded))
                    .frame(maxWidth: .infinity, minHeight: 52)
            }
            .buttonStyle(.borderedProminent)
            .tint(.red)
        }
        .padding(.horizontal)
        .padding(.vertical, 8)
        .background(.ultraThinMaterial)
    }
}

struct StatusBar: View {
    @EnvironmentObject var broadcaster: Broadcaster
    @EnvironmentObject var library: Library

    var body: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(broadcaster.isReady ? Color.green : Color.orange)
                .frame(width: 10, height: 10)
            Text(broadcaster.statusText).font(.footnote)
            Spacer()
            if library.devices.count > 1, let device = library.activeDevice {
                Text(device.name).font(.footnote).foregroundStyle(.secondary)
            }
        }
    }
}

/// A card-style section with a title.
struct Card<Content: View>: View {
    let title: String
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title).font(.headline)
            content
        }
        .padding()
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 18, style: .continuous).fill(Color(.secondarySystemBackground)))
    }
}

/// The big level dial. Drag around the ring to pick a level, tap the middle
/// to send the level shown.
struct LevelDial: View {
    let levels: [Int]
    @Binding var selection: Int
    let isActive: Bool
    let hint: String
    var onCommit: (Int) -> Void

    @State private var dragLevel: Int?

    private static let arc = 0.75          // the ring covers 270°
    private static let startAngle = 135.0  // starting at the bottom left

    var body: some View {
        GeometryReader { geo in
            let size = min(geo.size.width, geo.size.height)
            let shown = dragLevel ?? selection
            ZStack {
                Circle()
                    .trim(from: 0, to: Self.arc)
                    .stroke(Color.primary.opacity(0.12), style: StrokeStyle(lineWidth: size * 0.08, lineCap: .round))
                    .rotationEffect(.degrees(Self.startAngle))
                Circle()
                    .trim(from: 0, to: Self.arc * max(fraction(for: shown), 0.015))
                    .stroke(AngularGradient(colors: [.purple, .pink, .orange],
                                            center: .center,
                                            startAngle: .degrees(0),
                                            endAngle: .degrees(270)),
                            style: StrokeStyle(lineWidth: size * 0.08, lineCap: .round))
                    .rotationEffect(.degrees(Self.startAngle))
                    .opacity(isActive ? 1 : 0.35)
                    .shadow(color: .pink.opacity(isActive ? 0.6 : 0), radius: 12)
                VStack(spacing: 2) {
                    Text("\(shown)")
                        .font(.system(size: size * 0.3, weight: .heavy, design: .rounded))
                        .monospacedDigit()
                        .foregroundStyle(isActive ? Color.primary : Color.secondary)
                    Text(isActive ? "RUNNING" : hint)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(isActive ? Color.pink : Color.secondary)
                }
            }
            .frame(width: size, height: size)
            .position(x: geo.size.width / 2, y: geo.size.height / 2)
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { value in
                        guard let level = level(at: value.location, in: geo.size) else { return }
                        if level != dragLevel {
                            dragLevel = level
                            Haptics.tick()
                        }
                    }
                    .onEnded { value in
                        let level = dragLevel ?? selection
                        dragLevel = nil
                        selection = level
                        onCommit(level)
                    }
            )
        }
        .aspectRatio(1, contentMode: .fit)
        .accessibilityElement()
        .accessibilityLabel("Level")
        .accessibilityValue("\(selection)")
        .accessibilityAdjustableAction { direction in
            guard let i = levels.firstIndex(of: selection) else { return }
            let next = direction == .increment ? min(i + 1, levels.count - 1) : max(i - 1, 0)
            selection = levels[next]
            onCommit(selection)
        }
    }

    private func fraction(for level: Int) -> Double {
        guard levels.count > 1, let i = levels.firstIndex(of: level) else { return 1 }
        return Double(i) / Double(levels.count - 1)
    }

    /// The level under a touch on the ring, or nil for a touch in the middle.
    private func level(at point: CGPoint, in size: CGSize) -> Int? {
        guard !levels.isEmpty else { return nil }
        let dx = Double(point.x - size.width / 2)
        let dy = Double(point.y - size.height / 2)
        let radius = Double(min(size.width, size.height)) / 2
        if (dx * dx + dy * dy).squareRoot() < radius * 0.55 { return nil }
        var degrees = atan2(dy, dx) * 180 / .pi - Self.startAngle
        while degrees < 0 { degrees += 360 }
        while degrees >= 360 { degrees -= 360 }
        if degrees > 270 { degrees = degrees < 315 ? 270 : 0 }
        let index = Int((degrees / 270 * Double(levels.count - 1)).rounded())
        return levels[min(max(index, 0), levels.count - 1)]
    }
}

/// A small bar graph of a pattern: width is time, height is level.
struct PatternGraph: View {
    let steps: [PatternStep]
    var highlight: Int?

    var body: some View {
        GeometryReader { geo in
            let total = max(steps.reduce(0) { $0 + $1.seconds }, 1)
            let peak = Double(max(7, steps.map(\.frequency).max() ?? 7))
            let gaps = CGFloat(max(steps.count - 1, 0)) * 2
            let usable = max(geo.size.width - gaps, 1)
            HStack(alignment: .bottom, spacing: 2) {
                ForEach(Array(steps.enumerated()), id: \.element.id) { index, step in
                    let width = max(2, usable * CGFloat(step.seconds / total))
                    let height = step.frequency == 0
                        ? 3
                        : max(4, geo.size.height * CGFloat(Double(step.frequency) / peak))
                    RoundedRectangle(cornerRadius: 2)
                        .fill(color(index: index, step: step))
                        .frame(width: width, height: height)
                }
            }
            .frame(width: geo.size.width, height: geo.size.height, alignment: .bottomLeading)
            .clipped()
        }
    }

    private func color(index: Int, step: PatternStep) -> Color {
        if step.frequency == 0 { return Color.gray.opacity(0.4) }
        if let highlight { return index == highlight ? .pink : Color.pink.opacity(0.35) }
        return Color.pink.opacity(0.75)
    }
}
