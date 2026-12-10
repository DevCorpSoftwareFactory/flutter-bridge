import 'dart:convert';

import 'package:flutter_dev_bridge/flutter_dev_bridge.dart';
import 'package:flutter_test/flutter_test.dart';

/// Capabilities are part of the contract: the client refuses ops the app does
/// not advertise, so nothing may be advertised that would fail.
void main() {
  late FlutterBridge bridge;

  setUpAll(() {
    TestWidgetsFlutterBinding.ensureInitialized();
    bridge = FlutterBridge.init(
      state: StateRegistry()
        ..register('counter', read: () => 0)
        ..register('writable', read: () => 0, write: (_) {}),
      config: FlutterBridgeConfig(allowStateWrite: true),
    );
  });

  Future<Map<String, dynamic>> callOp(String name) async {
    final response = await bridge.registrar.invoke(
      name,
      {'payload': jsonEncode({'v': 1, 'args': <String, dynamic>{}})},
    );
    return FlutterBridge.decodeEnvelope(response);
  }

  /// Restores the global logging hooks so the test binding's invariant checks
  /// pass (LogCapture replaces debugPrint and FlutterError.onError).
  Future<void> runBridged(Future<void> Function() body) async {
    try {
      await body();
    } finally {
      bridge.logs.uninstall();
    }
  }

  testWidgets('advertises state.write only with allowStateWrite and a writable path', (tester) async {
    await runBridged(() async {
      final response = await callOp('core.ping');
      final caps = (response['data'] as Map<String, dynamic>)['capabilities'] as List;
      expect(caps, containsAll(['logs', 'objects', 'screen', 'frames', 'state.read']));
      expect(caps, contains('state.write'));
      // UI interaction is debug-gated, and tests run in debug mode.
      expect(caps, contains('ui'));
    });
  });
}
