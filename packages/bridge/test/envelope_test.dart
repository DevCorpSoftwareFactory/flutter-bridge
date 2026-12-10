import 'dart:convert';

import 'package:flutter_dev_bridge/src/core/envelope.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('envelope', () {
    test('decodes an empty payload to empty args', () {
      final payload = decodePayload(const <String, String>{}, op: 'x.y');
      expect(payloadArgs(payload), isEmpty);
    });

    test('decodes args and id from JSON payloads', () {
      final payload = decodePayload(
        {'payload': jsonEncode({'v': 1, 'id': 'abc', 'args': {'path': 'cart.items'}})},
        op: 'state.getState',
      );
      expect(payloadId(payload), 'abc');
      expect(payloadArgs(payload)['path'], 'cart.items');
    });

    test('rejects malformed JSON and non-object payloads', () {
      expect(
        () => decodePayload({'payload': '{nope'}, op: 'x.y'),
        throwsA(isA<BridgeException>().having((e) => e.code, 'code', BridgeErrorCode.badRequest)),
      );
      expect(
        () => decodePayload({'payload': '[1,2]'}, op: 'x.y'),
        throwsA(isA<BridgeException>()),
      );
    });

    test('encodes success envelopes with id and meta', () {
      final response = encodeSuccess({'a': 1}, id: 'id-1', meta: {'elapsedMs': 2});
      final decoded = jsonDecode(response['result'] as String) as Map<String, dynamic>;
      expect(decoded['ok'], isTrue);
      expect(decoded['id'], 'id-1');
      expect(decoded['data'], {'a': 1});
      expect(decoded['meta'], {'elapsedMs': 2});
    });

    test('encodes BridgeException failures with code, message and details', () {
      final response = encodeFailure(
        BridgeException(BridgeErrorCode.notFound, 'no path', {'path': 'x'}),
      );
      final decoded = jsonDecode(response['result'] as String) as Map<String, dynamic>;
      expect(decoded['ok'], isFalse);
      final error = decoded['error'] as Map<String, dynamic>;
      expect(error['code'], 'NOT_FOUND');
      expect(error['message'], 'no path');
      expect(error['details'], {'path': 'x'});
    });

    test('maps unknown errors to INTERNAL', () {
      final response = encodeFailure(StateError('boom'));
      final decoded = jsonDecode(response['result'] as String) as Map<String, dynamic>;
      expect((decoded['error'] as Map<String, dynamic>)['code'], 'INTERNAL');
    });

    test('includes the stack in INTERNAL error details', () {
      final stack = StackTrace.fromString('at explode (cart.dart:12)');
      final response = encodeFailure(StateError('boom'), stack: stack);
      final decoded = jsonDecode(response['result'] as String) as Map<String, dynamic>;
      final error = decoded['error'] as Map<String, dynamic>;
      expect(error['code'], 'INTERNAL');
      final details = error['details'] as Map<String, dynamic>;
      expect(details['stack'], contains('cart.dart:12'));
    });

    test('keeps BridgeException details and ignores the stack parameter', () {
      final response = encodeFailure(
        BridgeException(BridgeErrorCode.notFound, 'no path', {'path': 'x'}),
        stack: StackTrace.fromString('at explode (cart.dart:12)'),
      );
      final decoded = jsonDecode(response['result'] as String) as Map<String, dynamic>;
      final error = decoded['error'] as Map<String, dynamic>;
      expect(error['details'], {'path': 'x'});
    });
  });
}
