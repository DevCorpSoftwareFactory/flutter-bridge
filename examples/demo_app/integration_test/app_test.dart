import 'package:demo_app/main.dart' as app;
import 'package:demo_app/main.dart' show cart;
import 'package:flutter_dev_bridge/flutter_dev_bridge.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

/// Runs the real YAML flow against the app on a device/simulator:
///
///   flutter test integration_test
///
/// This exercises real pointer injection (no WidgetTester harness), real
/// frames and the real flow engine.
void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('runs the add_and_checkout flow end to end', (tester) async {
    await app.main();
    await tester.pumpAndSettle();

    final bridge = FlutterBridge.instance;

    Future<Map<String, dynamic>> op(String name, Map<String, dynamic> args) async {
      final response = await bridge.registrar.invoke(
        name,
        {'payload': '{"v":1,"args":${_json(args)}}'},
      );
      return FlutterBridge.decodeEnvelope(response);
    }

    final started = await op('flows.run', {'name': 'add_and_checkout'});
    expect(started['ok'], isTrue, reason: '$started');
    final runId = (started['data'] as Map<String, dynamic>)['runId'] as String;

    Map<String, dynamic>? result;
    for (var i = 0; i < 300; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 100));
      await tester.pump();
      final status = await op('flows.status', {'runId': runId});
      if ((status['data'] as Map<String, dynamic>)['status'] != 'running') {
        result = (await op('flows.result', {'runId': runId, 'includeScreenshots': true}))['data']
            as Map<String, dynamic>;
        break;
      }
    }

    expect(result, isNotNull, reason: 'flow did not finish');
    expect(result!['status'], 'passed', reason: '$result');
    final steps = result['steps'] as List;
    expect(steps.length, greaterThanOrEqualTo(6), reason: '$steps');
    expect(steps.every((s) => (s as Map)['status'] == 'passed'), isTrue);
    expect(cart.items, isEmpty);
  });
}

String _json(Object? value) {
  if (value == null) return 'null';
  if (value is num || value is bool) return '$value';
  if (value is String) return '"${value.replaceAll('"', '\\"')}"';
  if (value is List) return '[${value.map(_json).join(',')}]';
  if (value is Map) {
    return '{${value.entries.map((e) => '"${e.key}":${_json(e.value)}').join(',')}}';
  }
  throw ArgumentError('not JSON encodable: $value');
}
