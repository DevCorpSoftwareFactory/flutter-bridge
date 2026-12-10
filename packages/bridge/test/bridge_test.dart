import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_dev_bridge/flutter_dev_bridge.dart';
import 'package:flutter_dev_bridge/src/logs/log_capture.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  late FlutterBridge bridge;
  late StateRegistry state;
  late NetCapture net;

  setUpAll(() {
    TestWidgetsFlutterBinding.ensureInitialized();
    state = StateRegistry()
      ..register('counter', read: () => 1)
      ..register('writable', read: () => 0, write: (_) {});
    net = NetCapture();
    bridge = FlutterBridge.init(
      state: state,
      actions: ActionRegistry()..register('noop', (args) => 'ok'),
      flows: FlowRegistry()..registerYaml('name: f\nsteps:\n  - delay: {ms: 1}\n'),
      net: net,
      config: FlutterBridgeConfig(appName: 'test_app', version: '1.0.0', device: 'unit-test-device'),
    );
  });

  /// Calls an op through the same envelope path the VM service uses.
  Future<Map<String, dynamic>> callOp(String name, [Map<String, dynamic>? args]) async {
    final response = await bridge.registrar.invoke(
      name,
      {'payload': jsonEncode({'v': 1, 'args': args ?? <String, dynamic>{}})},
    );
    return FlutterBridge.decodeEnvelope(response);
  }

  /// Runs a test body and restores the global logging hooks afterwards, so the
  /// test framework's invariant checks pass.
  Future<void> runBridged(Future<void> Function() body) async {
    try {
      await body();
    } finally {
      bridge.logs.uninstall();
    }
  }

  testWidgets('registers every expected service extension', (tester) async {
    await runBridged(() async {
      final ops = bridge.describeOps().keys;
      expect(ops, contains('ext.flutter.bridge.core.ping'));
      expect(ops, contains('ext.flutter.bridge.logs.getLogs'));
      expect(ops, contains('ext.flutter.bridge.state.getState'));
      expect(ops, contains('ext.flutter.bridge.ui.tap'));
      expect(ops, contains('ext.flutter.bridge.screen.capture'));
      expect(ops, contains('ext.flutter.bridge.frames.stats'));
      expect(ops, contains('ext.flutter.bridge.actions.runAction'));
      expect(ops, contains('ext.flutter.bridge.flows.run'));
      expect(ops, contains('ext.flutter.bridge.net.getRequests'));
      expect(ops, contains('ext.flutter.bridge.objects.dispose'));
    });
  });

  testWidgets('answers core.ping with capabilities and limits', (tester) async {
    await runBridged(() async {
      final response = await callOp('core.ping');
      expect(response['ok'], isTrue);
      final data = response['data'] as Map<String, dynamic>;
      expect(data['protocol'], '1.0.0');
      expect(data['bridge'], '0.1.0');
      expect(
        data['capabilities'],
        containsAll(['logs', 'objects', 'ui', 'screen', 'frames', 'state.read', 'actions', 'flows', 'net']),
      );
      // A writable path exists, but allowStateWrite is false: advertising
      // state.write would promise an op that fails with DISABLED.
      expect(data['capabilities'], isNot(contains('state.write')));
      expect((data['limits'] as Map<String, dynamic>)['logBuffer'], 10000);
      expect(data['mode'], 'debug');
    });
  });

  testWidgets('adds meta.elapsedMs to every successful response', (tester) async {
    await runBridged(() async {
      final response = await callOp('core.ping');
      final meta = response['meta'] as Map<String, dynamic>;
      expect(meta['elapsedMs'], isA<int>());
      expect(meta['elapsedMs'] as int, greaterThanOrEqualTo(0));
    });
  });

  testWidgets('rejects malformed payloads with BAD_REQUEST', (tester) async {
    await runBridged(() async {
      final response = FlutterBridge.decodeEnvelope(
        await bridge.registrar.invoke('core.ping', {'payload': '{broken'}),
      );
      expect(response['ok'], isFalse);
      expect((response['error'] as Map<String, dynamic>)['code'], 'BAD_REQUEST');
    });
  });

  testWidgets('serves state ops through the envelope', (tester) async {
    await runBridged(() async {
      final response = await callOp('state.getState', {'path': 'counter'});
      expect(response['ok'], isTrue);
      expect((response['data'] as Map<String, dynamic>)['value'], 1);

      final missing = await callOp('state.getState', {'path': 'nope'});
      expect(missing['ok'], isFalse);
      expect((missing['error'] as Map<String, dynamic>)['code'], 'NOT_FOUND');
    });
  });

  testWidgets('returns a top-level \$ref for object state values', (tester) async {
    await runBridged(() async {
      final thing = Object();
      state.register('thing', read: () => thing);
      final response = await callOp('state.getState', {'path': 'thing'});
      expect(response['ok'], isTrue);
      final data = response['data'] as Map<String, dynamic>;
      final value = data['value'] as Map<String, dynamic>;
      final ref = value['\$ref'];
      expect(ref, isA<String>());
      expect(data['\$ref'], ref);
      expect(bridge.objectStore.get(ref as String), same(thing));
    });
  });

  testWidgets('reports the stack of unexpected errors as INTERNAL details', (tester) async {
    await runBridged(() async {
      bridge.registrar.register('test.boom', (args) => throw StateError('kaboom'));
      final response = await callOp('test.boom');
      expect(response['ok'], isFalse);
      final error = response['error'] as Map<String, dynamic>;
      expect(error['code'], 'INTERNAL');
      final details = error['details'] as Map<String, dynamic>;
      expect(details['stack'], contains('bridge_test.dart'));
    });
  });

  testWidgets('writes state only when allowed by the config', (tester) async {
    await runBridged(() async {
      final denied = await callOp('state.setState', {'path': 'writable', 'value': 1});
      expect((denied['error'] as Map<String, dynamic>)['code'], 'DISABLED');
    });
  });

  testWidgets('runs actions and reports their result', (tester) async {
    await runBridged(() async {
      final response = await callOp('actions.runAction', {'name': 'noop'});
      expect(response['ok'], isTrue);
      final data = response['data'] as Map<String, dynamic>;
      expect(data['result'], 'ok');
      expect(data['durationMs'], isA<int>());
    });
  });

  testWidgets('lists registered flows', (tester) async {
    await runBridged(() async {
      final response = await callOp('flows.list');
      final flows = (response['data'] as Map<String, dynamic>)['flows'] as List;
      expect(flows.single['name'], 'f');
    });
  });

  testWidgets('reports app info from the running app', (tester) async {
    await runBridged(() async {
      await tester.pumpWidget(MaterialApp(themeMode: ThemeMode.dark, home: const Scaffold()));
      final response = await callOp('core.getAppInfo');
      final data = response['data'] as Map<String, dynamic>;
      expect(data['appName'], 'test_app');
      expect(data['version'], '1.0.0');
      expect(data['device'], 'unit-test-device');
      expect(data['themeMode'], 'dark');
      expect(data['platform'], isNotEmpty);
    });
  });

  testWidgets('applies core.setConfig', (tester) async {
    await runBridged(() async {
      final response = await callOp('core.setConfig', {
        'redact': ['secret=\\w+'],
        'logBuffer': 500,
      });
      final applied = (response['data'] as Map<String, dynamic>)['applied'] as List;
      expect(applied, containsAll(['redact', 'logBuffer']));
      expect(bridge.logs.capacity, 500);
      bridge.logs.add(BridgeLogLevel.info, 't', 'secret=abc');
      expect(bridge.logs.query().last.message, contains('<redacted>'));
      // The new patterns must also reach the network capture.
      final entry = net.record(method: 'POST', uri: '/login', requestBody: 'secret=abc');
      expect(entry.detailJson(includeBody: true)['requestBody'], '<redacted>');
      expect(net.redact('secret=abc'), '<redacted>');
    });
  });

  testWidgets('rejects screen.capture formats other than png', (tester) async {
    await runBridged(() async {
      final response = await callOp('screen.capture', {'format': 'jpeg'});
      expect(response['ok'], isFalse);
      expect((response['error'] as Map<String, dynamic>)['code'], 'UNSUPPORTED');
    });
  });

  testWidgets('disposes object ids', (tester) async {
    await runBridged(() async {
      final ref = bridge.objectStore.store(Object())['\$ref'] as String;
      final response = await callOp('objects.dispose', {
        'ids': [ref],
      });
      expect((response['data'] as Map<String, dynamic>)['disposed'], 1);
      expect(bridge.objectStore.get(ref), isNull);
    });
  });
}
