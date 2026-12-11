import 'dart:convert';

import 'package:flutter_dev_bridge/flutter_dev_bridge.dart';
import 'package:flutter_test/flutter_test.dart';

/// BRIDGE_AUTH_TOKEN end to end on the app side: the registrar requires the
/// configured token on every op, including `core.ping`.
void main() {
  const token = 'unit-test-token.123';
  late FlutterBridge bridge;

  setUpAll(() {
    TestWidgetsFlutterBinding.ensureInitialized();
    bridge = FlutterBridge.init(
      config: FlutterBridgeConfig(authToken: token),
      state: StateRegistry()..register('counter', read: () => 1),
    );
  });

  /// LogCapture installs global print/debugPrint hooks; the test framework
  /// fails a test that leaves those debug variables changed, so each body
  /// restores them before the invariant check runs.
  Future<void> bridged(Future<void> Function() body) async {
    try {
      await body();
    } finally {
      bridge.logs.uninstall();
    }
  }

  /// Calls an op exactly as the VM service does, with an optional payload token.
  Future<Map<String, dynamic>> call(
    String op, {
    String? payloadToken,
    Map<String, dynamic>? args,
  }) async {
    final response = await bridge.registrar.invoke(op, {
      'payload': jsonEncode(<String, dynamic>{
        'v': 1,
        'args': args ?? <String, dynamic>{},
        if (payloadToken != null) 'token': payloadToken,
      }),
    });
    return FlutterBridge.decodeEnvelope(response);
  }

  String? errorCode(Map<String, dynamic> response) =>
      (response['error'] as Map<String, dynamic>?)?['code'] as String?;

  testWidgets('accepts the configured token for core.ping and a normal op', (tester) async {
    await bridged(() async {
      final ping = await call('core.ping', payloadToken: token);
      expect(ping['ok'], isTrue);
      expect((ping['data'] as Map<String, dynamic>)['protocol'], '1.0.0');

      final state = await call('state.getState', payloadToken: token, args: {'path': 'counter'});
      expect(state['ok'], isTrue);
      expect((state['data'] as Map<String, dynamic>)['value'], 1);
    });
  });

  testWidgets('rejects a missing token before the handler runs', (tester) async {
    await bridged(() async {
      final ping = await call('core.ping');
      expect(ping['ok'], isFalse);
      expect(errorCode(ping), 'UNAUTHORIZED');
      expect(ping.containsKey('data'), isFalse);

      final state = await call('state.getState', args: {'path': 'counter'});
      expect(state['ok'], isFalse);
      expect(errorCode(state), 'UNAUTHORIZED');
      expect(state.containsKey('data'), isFalse);
    });
  });

  testWidgets('rejects a wrong token with the same answer as a missing one', (tester) async {
    await bridged(() async {
      final wrongPing = await call('core.ping', payloadToken: 'not-the-token');
      final missingPing = await call('core.ping');
      expect(errorCode(wrongPing), 'UNAUTHORIZED');
      expect(errorCode(missingPing), 'UNAUTHORIZED');
      // The error must not reveal whether a token was supplied or how close it
      // was: same code, same message.
      expect(
        (wrongPing['error'] as Map<String, dynamic>)['message'],
        (missingPing['error'] as Map<String, dynamic>)['message'],
      );

      final wrongState = await call('state.getState', payloadToken: 'not-the-token', args: {'path': 'counter'});
      expect(errorCode(wrongState), 'UNAUTHORIZED');
    });
  });

  testWidgets('never records the token in the log buffer', (tester) async {
    await bridged(() async {
      await call('core.ping', payloadToken: token);
      await call('core.ping', payloadToken: 'wrong');
      await call('state.getState', payloadToken: token, args: {'path': 'counter'});
      final messages = bridge.logs.query().map((entry) => entry.message).join('\n');
      expect(messages, isNot(contains(token)));
      expect(messages, isNot(contains('not-the-token')));
    });
  });
}
