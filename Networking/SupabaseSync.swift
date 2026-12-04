import Foundation

/// Receives room snapshots over API Gateway WebSockets and uses the existing
/// viewer-authorized Edge Function for initial state, deadline processing, and
/// recovery. The HTTP game-api remains the only command path.
final class SupabaseSync: GameSyncing {
    private var syncTask: Task<Void, Never>?
    private var socketTask: URLSessionWebSocketTask?
    private var connected = false

    deinit {
        syncTask?.cancel()
        socketTask?.cancel(with: .goingAway, reason: nil)
    }

    func subscribe(roomID: String, onUpdate: @escaping @MainActor (GameState, String?) -> Void) {
        unsubscribe(roomID: roomID)
        GameLog.subscriptionStarted(roomID: roomID)
        syncTask = Task { [weak self] in
            guard let self, let id = UUID(uuidString: roomID) else { return }
            let cursor = RoomSyncCursor()

            func fetchState() async {
                do {
                    let response = try await GameCommandClient.shared.roomState(roomID: id, playerID: ProfileService.deviceID)
                    guard let remote = response.state else { return }
                    let version = response.serverVersion ?? remote.version
                    guard await cursor.accept(version: version, deadlineAt: response.deadlineAt) else { return }
                    await MainActor.run {
                        GameLog.remoteStateReceived(state: remote)
                        onUpdate(remote, remote.hostID)
                    }
                } catch {
                    // The next push, reconnect, or recovery fetch can heal a transient failure.
                }
            }

            func apply(_ data: Data) async {
                guard let message = try? JSONDecoder().decode(PushedRoomState.self, from: data),
                      let remote = message.state,
                      let version = message.serverVersion,
                      await cursor.accept(version: version, deadlineAt: message.deadlineAt) else { return }
                var state = remote
                state.stateVersion = version
                await MainActor.run {
                    GameLog.remoteStateReceived(state: state)
                    onUpdate(state, state.hostID)
                }
            }

            let socketURL = Self.socketURL(roomID: roomID, playerID: ProfileService.deviceID)
            var reconnectDelay: Duration = .seconds(1)
            while !Task.isCancelled {
                if let socketURL {
                    let socket = URLSession.shared.webSocketTask(with: socketURL)
                    self.socketTask = socket
                    socket.resume()
                    self.connected = true
                    await fetchState()
                    let heartbeatMonitor = SocketHeartbeatMonitor()
                    let heartbeat = Task {
                        while !Task.isCancelled {
                            try? await Task.sleep(for: .seconds(30))
                            guard !Task.isCancelled else { return }
                            await heartbeatMonitor.markSent()
                            try? await socket.send(.string("{\"action\":\"heartbeat\"}"))
                            try? await Task.sleep(for: .seconds(10))
                            guard !Task.isCancelled else { return }
                            if await heartbeatMonitor.timedOut {
                                socket.cancel(with: .abnormalClosure, reason: nil)
                                return
                            }
                        }
                    }
                    let recoveryPoll = Task {
                        while !Task.isCancelled {
                            let interval = await cursor.pollInterval()
                            try? await Task.sleep(for: interval)
                            guard !Task.isCancelled else { return }
                            await fetchState()
                        }
                    }
                    do {
                        while !Task.isCancelled {
                            let message = try await socket.receive()
                            switch message {
                            case .data(let data):
                                if await self.handleHeartbeat(data, monitor: heartbeatMonitor) { continue }
                                await apply(data)
                                reconnectDelay = .seconds(1)
                            case .string(let string):
                                let data = Data(string.utf8)
                                if await self.handleHeartbeat(data, monitor: heartbeatMonitor) { continue }
                                await apply(data)
                                reconnectDelay = .seconds(1)
                            @unknown default: break
                            }
                        }
                    } catch {
                        recoveryPoll.cancel()
                        self.connected = false
                        socket.cancel(with: .goingAway, reason: nil)
                        self.socketTask = nil
                        if !Task.isCancelled { await fetchState() }
                    }
                    heartbeat.cancel()
                    recoveryPoll.cancel()
                }
                let interval: Duration
                if self.connected {
                    interval = await cursor.pollInterval()
                } else {
                    interval = .seconds(5)
                }
                try? await Task.sleep(for: interval)
                guard !Task.isCancelled else { return }
                await fetchState()
                if !self.connected {
                    try? await Task.sleep(for: reconnectDelay)
                    reconnectDelay = min(.seconds(30), reconnectDelay * 2)
                }
            }
        }
    }

    func unsubscribe(roomID: String) {
        syncTask?.cancel()
        syncTask = nil
        socketTask?.cancel(with: .goingAway, reason: nil)
        socketTask = nil
        connected = false
        GameLog.subscriptionStopped(roomID: roomID)
    }

    private static func socketURL(roomID: String, playerID: String) -> URL? {
        guard !RealtimeConstants.webSocketURL.contains("REPLACE_WITH_API_ID"),
              var components = URLComponents(string: RealtimeConstants.webSocketURL) else { return nil }
        components.queryItems = [
            URLQueryItem(name: "roomID", value: roomID),
            URLQueryItem(name: "playerID", value: playerID),
        ]
        return components.url
    }

    private func handleHeartbeat(_ data: Data, monitor: SocketHeartbeatMonitor) async -> Bool {
        guard let message = try? JSONDecoder().decode(PushedRoomState.self, from: data),
              message.action == "heartbeat" else { return false }
        await monitor.acknowledge()
        return true
    }

    fileprivate static func parseDate(_ value: String?) -> Date? {
        guard let value else { return nil }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.date(from: value) ?? ISO8601DateFormatter().date(from: value)
    }
}

private actor RoomSyncCursor {
    private var lastSeenVersion: Int?
    private var deadline: Date?

    func accept(version: Int, deadlineAt: String?) -> Bool {
        guard lastSeenVersion.map({ version > $0 }) ?? true else { return false }
        lastSeenVersion = version
        deadline = SupabaseSync.parseDate(deadlineAt)
        return true
    }

    func pollInterval() -> Duration {
        guard let deadline else { return .seconds(30) }
        return min(.seconds(30), max(.seconds(1), .milliseconds(Int64(deadline.timeIntervalSinceNow * 1000))))
    }
}

private actor SocketHeartbeatMonitor {
    private var lastSentAt: Date?
    private var lastAcknowledgedAt: Date?

    var timedOut: Bool {
        guard let lastSentAt else { return false }
        return lastAcknowledgedAt.map { $0 < lastSentAt } ?? true
    }

    func markSent() { lastSentAt = Date() }
    func acknowledge() { lastAcknowledgedAt = Date() }
}

private struct PushedRoomState: Decodable {
    let action: String?
    let serverVersion: Int?
    let deadlineAt: String?
    let state: GameState?
}
