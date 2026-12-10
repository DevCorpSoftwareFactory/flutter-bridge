import 'dart:convert';

/// Stores non-JSON values behind `$ref` ids so responses stay JSON-safe, and
/// tracks ids per group so a client can dispose them (docs/BRIDGE_PROTOCOL.md
/// §4).
class ObjectStore {
  ObjectStore({this.maxGroups = 200, this.maxObjectsPerGroup = 2000});

  final int maxGroups;
  final int maxObjectsPerGroup;

  final Map<String, Map<String, Object?>> _groups = <String, Map<String, Object?>>{};
  final List<String> _groupOrder = <String>[];
  int _counter = 0;

  static const String defaultGroup = 'default';

  /// Encodes [value] to JSON-compatible data, storing unknown objects as
  /// `{ '$ref': ..., '$type': ... }`.
  Object? encode(Object? value, {String group = defaultGroup, int depth = 0}) {
    if (depth > 32) return '<max depth>';
    if (value == null || value is num || value is bool || value is String) return value;
    if (value is Map) {
      return <String, dynamic>{
        for (final entry in value.entries)
          entry.key.toString(): encode(entry.value, group: group, depth: depth + 1),
      };
    }
    if (value is List) {
      return <dynamic>[for (final item in value) encode(item, group: group, depth: depth + 1)];
    }
    if (value is DateTime) return value.toIso8601String();
    if (value is Uri) return value.toString();
    try {
      // Already JSON-encodable collections of primitives.
      jsonEncode(value);
      return value;
    } on JsonUnsupportedObjectError {
      return store(value, group: group);
    }
  }

  Map<String, dynamic> store(Object object, {String group = defaultGroup}) {
    final objects = _groupOf(group);
    if (objects.length >= maxObjectsPerGroup) {
      throw StateError('object group $group is full ($maxObjectsPerGroup); dispose it first');
    }
    final id = 'obj_${++_counter}';
    objects[id] = object;
    return <String, dynamic>{'\$ref': id, '\$type': object.runtimeType.toString()};
  }

  Map<String, Object?> _groupOf(String group) {
    final existing = _groups[group];
    if (existing != null) return existing;
    if (_groupOrder.length >= maxGroups) {
      final evicted = _groupOrder.removeAt(0);
      _groups.remove(evicted);
    }
    final created = <String, Object?>{};
    _groups[group] = created;
    _groupOrder.add(group);
    return created;
  }

  Object? get(String id, {String? group}) {
    if (group != null) return _groups[group]?[id];
    for (final objects in _groups.values) {
      if (objects.containsKey(id)) return objects[id];
    }
    return null;
  }

  int dispose(List<String> ids, {String? group}) {
    var disposed = 0;
    final groups = group != null ? <Map<String, Object?>>[_groups[group] ?? <String, Object?>{}] : _groups.values.toList();
    for (final objects in groups) {
      for (final id in ids) {
        if (objects.remove(id) != null) disposed++;
      }
    }
    return disposed;
  }

  int disposeGroup(String group) {
    final objects = _groups.remove(group);
    _groupOrder.remove(group);
    return objects?.length ?? 0;
  }
}
