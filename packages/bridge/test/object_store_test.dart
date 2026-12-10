import 'package:flutter_dev_bridge/src/core/object_store.dart';
import 'package:flutter_test/flutter_test.dart';

class _Thing {
  _Thing(this.name);
  final String name;
}

void main() {
  group('ObjectStore', () {
    test('leaves JSON values untouched', () {
      final store = ObjectStore();
      expect(store.encode({'a': 1, 'b': [true, null, 'x']}), {'a': 1, 'b': [true, null, 'x']});
      expect(store.encode(DateTime.utc(2026, 1, 2)), '2026-01-02T00:00:00.000Z');
      expect(store.encode(Uri.parse('https://x.test/a')), 'https://x.test/a');
    });

    test('stores non-JSON objects behind \$ref ids and retrieves them', () {
      final store = ObjectStore();
      final thing = _Thing('cart');
      final encoded = store.encode({'model': thing}) as Map<String, dynamic>;
      final ref = encoded['model'] as Map<String, dynamic>;
      expect(ref['\$type'], '_Thing');
      final id = ref['\$ref'] as String;
      expect(store.get(id), same(thing));
    });

    test('disposes ids by group', () {
      final store = ObjectStore();
      final a = store.store(_Thing('a'), group: 'g1')['\$ref'] as String;
      final b = store.store(_Thing('b'), group: 'g2')['\$ref'] as String;
      expect(store.dispose([a], group: 'g1'), 1);
      expect(store.get(a), isNull);
      expect(store.get(b), isNotNull);
      expect(store.dispose([b]), 1);
    });

    test('enforces per-group capacity with an actionable error', () {
      final store = ObjectStore(maxObjectsPerGroup: 2);
      store.store(_Thing('1'));
      store.store(_Thing('2'));
      expect(() => store.store(_Thing('3')), throwsA(isA<StateError>()));
      store.disposeGroup('default');
      expect(() => store.store(_Thing('4')), returnsNormally);
    });

    test('evicts the oldest group when maxGroups is exceeded', () {
      final store = ObjectStore(maxGroups: 2);
      final old = store.store(_Thing('old'), group: 'g1')['\$ref'] as String;
      store.store(_Thing('x'), group: 'g2');
      store.store(_Thing('y'), group: 'g3');
      expect(store.get(old), isNull);
    });
  });
}
