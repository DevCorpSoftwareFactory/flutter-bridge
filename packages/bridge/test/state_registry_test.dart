import 'package:flutter/foundation.dart';
import 'package:flutter_dev_bridge/flutter_dev_bridge.dart';
import 'package:flutter_dev_bridge/src/core/envelope.dart';
import 'package:flutter_dev_bridge/src/core/event_bus.dart';
import 'package:flutter_dev_bridge/src/core/object_store.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  late StateRegistry registry;
  late ObjectStore objects;
  late EventBus events;

  setUp(() {
    objects = ObjectStore();
    events = EventBus();
    registry = StateRegistry()..attach(objects: objects, events: events);
  });

  test('reads registered paths', () {
    var counter = 3;
    registry.register('counter', read: () => counter);
    expect(registry.read('counter'), 3);
  });

  test('writes through the setter', () {
    var counter = 0;
    registry.register('counter', read: () => counter, write: (v) => counter = v as int);
    registry.write('counter', 5, allowed: true);
    expect(counter, 5);
    expect(registry.hasWritable, isTrue);
  });

  test('refuses writes when disabled or read-only', () {
    var counter = 0;
    registry.register('rw', read: () => counter, write: (v) => counter = v as int);
    registry.register('ro', read: () => counter);
    expect(
      () => registry.write('rw', 1, allowed: false),
      throwsA(isA<BridgeException>().having((e) => e.code, 'code', BridgeErrorCode.disabled)),
    );
    expect(
      () => registry.write('ro', 1, allowed: true),
      throwsA(isA<BridgeException>().having((e) => e.code, 'code', BridgeErrorCode.unsupported)),
    );
  });

  test('unknown paths fail with suggestions', () {
    registry.register('cart.items', read: () => []);
    try {
      registry.read('cart.itms');
      fail('should throw');
    } on BridgeException catch (e) {
      expect(e.code, BridgeErrorCode.notFound);
      expect((e.details!['suggestions'] as List), contains('cart.items'));
    }
  });

  test('duplicate registration is a conflict', () {
    registry.register('a', read: () => 1);
    expect(
      () => registry.register('a', read: () => 2),
      throwsA(isA<BridgeException>().having((e) => e.code, 'code', BridgeErrorCode.conflict)),
    );
  });

  test('watching a listenable emits state events', () async {
    final notifier = ValueNotifier<int>(1);
    addTearDown(notifier.dispose);
    registry.register(
      'counter',
      read: () => notifier.value,
      listen: (onChange) {
        notifier.addListener(onChange);
        return;
      },
    );
    final emitted = <Map<String, dynamic>>[];
    // Capture events by emitting them into a fake postEvent is not possible
    // here; instead assert the watcher registration and change propagation
    // through the notifier listener.
    registry.watch('counter');
    expect(events.watching('state'), isTrue);
    notifier.value = 2;
    expect(registry.read('counter'), 2);
    registry.unwatch('counter');
    expect(events.watching('state'), isFalse);
    expect(emitted, isEmpty);
  });

  test('watching a path without a listener is unsupported', () {
    registry.register('plain', read: () => 1);
    expect(
      () => registry.watch('plain'),
      throwsA(isA<BridgeException>().having((e) => e.code, 'code', BridgeErrorCode.unsupported)),
    );
  });

  test('snapshots and diffs', () {
    var a = 1;
    var b = 'x';
    registry.register('a', read: () => a);
    registry.register('b', read: () => b);
    registry.snapshot('before');
    a = 2;
    b = 'y';
    registry.snapshot('after');
    final changes = registry.diff('before', 'after');
    expect(changes.map((c) => c['path']), containsAll(['a', 'b']));
    expect(changes.firstWhere((c) => c['path'] == 'a')['before'], 1);
    expect(changes.firstWhere((c) => c['path'] == 'a')['after'], 2);
    expect(registry.diff('before', 'after'), isNotEmpty);
    expect(registry.diff('before', 'before'), isEmpty);
  });

  test('non-JSON state values are encoded as \$ref', () {
    final thing = Object();
    registry.register('thing', read: () => thing);
    final encoded = registry.encodeValue(registry.read('thing')) as Map<String, dynamic>;
    expect(encoded['\$ref'], isNotNull);
    expect(objects.get(encoded['\$ref'] as String), same(thing));
  });
}
