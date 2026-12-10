import 'package:flutter_dev_bridge/flutter_dev_bridge.dart';
import 'package:flutter_dev_bridge/src/core/envelope.dart';
import 'package:flutter_dev_bridge/src/core/event_bus.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('FlowDefinition', () {
    test('parses the YAML flow format', () {
      final flow = FlowDefinition.fromYaml('''
name: checkout
description: buy something
steps:
  - tap: { text: "Add to cart" }
  - expect_state: { path: cart.items, equals: [] }
  - delay: { ms: 100 }
''');
      expect(flow.name, 'checkout');
      expect(flow.description, 'buy something');
      expect(flow.steps.map((s) => s.type), ['tap', 'expect_state', 'delay']);
      expect(flow.steps.first.args['text'], 'Add to cart');
    });

    test('rejects unknown step types with the supported list', () {
      try {
        FlowDefinition.fromYaml('name: x\nsteps:\n  - teleport: {}\n');
        fail('should throw');
      } on BridgeException catch (e) {
        expect(e.code, BridgeErrorCode.badRequest);
        expect((e.details!['supported'] as List), contains('tap'));
      }
    });

    test('rejects missing name or empty steps', () {
      expect(() => FlowDefinition.fromYaml('steps:\n  - tap: {}\n'), throwsA(isA<BridgeException>()));
      expect(() => FlowDefinition.fromYaml('name: x\nsteps: []\n'), throwsA(isA<BridgeException>()));
    });

    test('rejects invalid YAML', () {
      expect(
        () => FlowDefinition.fromYaml('name: [unclosed'),
        throwsA(isA<BridgeException>().having((e) => e.code, 'code', BridgeErrorCode.badRequest)),
      );
    });
  });

  group('FlowRegistry', () {
    test('registers flows and rejects duplicates', () {
      final registry = FlowRegistry()..registerYaml('name: a\nsteps:\n  - delay: {ms: 1}\n');
      expect(registry['a'], isNotNull);
      expect(
        () => registry.registerYaml('name: a\nsteps:\n  - delay: {ms: 1}\n'),
        throwsA(isA<BridgeException>().having((e) => e.code, 'code', BridgeErrorCode.conflict)),
      );
    });
  });

  group('NetCapture', () {
    late NetCapture net;

    setUp(() {
      net = NetCapture()..attach(EventBus());
    });

    test('records exchanges and serves summaries', () {
      net.record(method: 'get', uri: 'https://api.test/users', statusCode: 200, duration: const Duration(milliseconds: 12));
      net.record(method: 'post', uri: 'https://api.test/login', statusCode: 401, requestBody: '{"user":"a"}');
      final list = net.list();
      expect(list.length, 2);
      expect(list.first.method, 'GET');
      expect(list.first.statusCode, 200);
      expect(list.first.durationMs, 12);
    });

    test('redacts sensitive headers and bodies', () {
      final entry = net.record(
        method: 'GET',
        uri: 'https://api.test/me',
        requestHeaders: {'Authorization': 'Bearer abc.def', 'Accept': 'application/json'},
        responseBody: 'token=Bearer xyz.123',
      );
      final detail = entry.detailJson(includeBody: true);
      final headers = detail['requestHeaders'] as Map<String, String>;
      expect(headers['Authorization'], '<redacted>');
      expect(headers['Accept'], 'application/json');
      expect(detail['responseBody'] as String, isNot(contains('xyz.123')));
    });

    test('finds by id, filters by seq and clears', () {
      final e1 = net.record(method: 'GET', uri: 'https://x/1');
      net.record(method: 'GET', uri: 'https://x/2');
      expect(net.byId(e1.id)?.uri, 'https://x/1');
      expect(net.list(sinceSeq: e1.seq).single.uri, 'https://x/2');
      expect(net.clear(), 2);
      expect(net.list(), isEmpty);
    });

    test('caps stored entries', () {
      final small = NetCapture(maxEntries: 3)..attach(EventBus());
      for (var i = 0; i < 5; i++) {
        small.record(method: 'GET', uri: 'https://x/$i');
      }
      expect(small.list().map((e) => e.uri), ['https://x/2', 'https://x/3', 'https://x/4']);
    });
  });
}
