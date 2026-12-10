import 'dart:convert';

import 'package:demo_app/main.dart';
import 'package:flutter_dev_bridge/flutter_dev_bridge.dart';
import 'package:flutter_dev_bridge/widget_tester_harness.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets('drives the demo UI and a state flow through the bridge', (tester) async {
    final bridge = FlutterBridge.init(
      state: StateRegistry()
        ..register('cart.items', read: () => cart.items.map((i) => i.toJson()).toList())
        ..register('cart.total', read: () => cart.total),
      flows: FlowRegistry()
        ..registerYaml('''
name: state_only
steps:
  - expect_state: { path: cart.items, equals: [] }
  - expect_state: { path: cart.total, equals: 0 }
  - log: { message: "state flow ran" }
'''),
      harness: WidgetTesterHarness(tester),
    );

    Future<Map<String, dynamic>> op(String name, Map<String, dynamic> args) async {
      final response = await bridge.registrar.invoke(
        name,
        {'payload': jsonEncode({'v': 1, 'args': args})},
      );
      return FlutterBridge.decodeEnvelope(response);
    }

    await tester.pumpWidget(const DemoApp());
    expect(cart.items, isEmpty);

    // Real UI interaction through the WidgetTester harness.
    final tap = await op('ui.tap', {
      'target': {'by': 'text', 'value': 'Laptop'},
    });
    expect(tap['ok'], isTrue, reason: '$tap');
    expect(cart.items.length, 1);
    expect(cart.items.single.name, 'Laptop');

    final state = await op('state.getState', {'path': 'cart.items'});
    expect((state['data'] as Map<String, dynamic>)['value'], isA<List>());

    final checkout = await op('ui.tap', {
      'target': {'by': 'key', 'value': 'checkout'},
    });
    expect(checkout['ok'], isTrue, reason: '$checkout');
    expect(cart.items, isEmpty);

    // A state/log-only flow runs to completion under the test clock.
    final started = await op('flows.run', {'name': 'state_only'});
    expect(started['ok'], isTrue, reason: '$started');
    final runId = (started['data'] as Map<String, dynamic>)['runId'] as String;

    Map<String, dynamic>? result;
    for (var i = 0; i < 100; i++) {
      await tester.pump(const Duration(milliseconds: 50));
      final status = await op('flows.status', {'runId': runId});
      final value = (status['data'] as Map<String, dynamic>)['status'];
      if (value != 'running') {
        result = (await op('flows.result', {'runId': runId}))['data'] as Map<String, dynamic>;
        break;
      }
    }
    expect(result, isNotNull, reason: 'flow did not finish');
    expect(result!['status'], 'passed', reason: '$result');
    expect((result['steps'] as List).length, 3);

    // The test framework checks that debug globals are restored before
    // tearDown runs, so uninstall here rather than in tearDown.
    bridge.logs.uninstall();
  });
}
