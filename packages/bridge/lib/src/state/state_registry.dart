import 'dart:convert';

import '../core/envelope.dart';
import '../core/event_bus.dart';
import '../core/object_store.dart';
import '../core/registrar.dart';

/// One exposed state path: a getter, an optional setter and an optional
/// change source.
class StateEntry {
  StateEntry({
    required this.path,
    required this.read,
    this.write,
    this.listen,
    this.type,
  });

  final String path;
  final Object? Function() read;
  final void Function(Object? value)? write;
  final void Function(void Function() onChange)? listen;
  final String? type;

  bool get readable => true;
  bool get writable => write != null;
  bool get watchable => listen != null;
}

/// Registry of app state exposed to the bridge by dot path
/// (e.g. `auth.user`, `cart.items`).
///
/// Create it in the app, register paths, and pass it to `FlutterBridge.init`,
/// which attaches the bridge internals:
///
/// ```dart
/// final state = StateRegistry()
///   ..register('counter', read: () => counter.value, write: (v) => counter.value = v as int);
/// FlutterBridge.init(state: state);
/// ```
class StateRegistry {
  StateRegistry();

  ObjectStore? _objects;
  EventBus? _events;

  void attach({required ObjectStore objects, required EventBus events}) {
    _objects = objects;
    _events = events;
  }

  ObjectStore get objects {
    final value = _objects;
    if (value == null) throw StateError('StateRegistry is not attached to a FlutterBridge');
    return value;
  }

  EventBus get events {
    final value = _events;
    if (value == null) throw StateError('StateRegistry is not attached to a FlutterBridge');
    return value;
  }

  /// Encodes a value to JSON-safe data (non-JSON objects become `$ref`s).
  Object? encodeValue(Object? value) => objects.encode(value);

  final Map<String, StateEntry> _entries = <String, StateEntry>{};
  final Map<String, Map<String, dynamic>> _snapshots = <String, Map<String, dynamic>>{};
  final Map<String, void Function()> _watchers = <String, void Function()>{};

  Iterable<String> get paths => _entries.keys;

  bool get hasWritable => _entries.values.any((e) => e.writable);

  void register(
    String path, {
    required Object? Function() read,
    void Function(Object? value)? write,
    void Function(void Function() onChange)? listen,
    String? type,
  }) {
    if (_entries.containsKey(path)) {
      throw BridgeException(BridgeErrorCode.conflict, 'state path $path is already registered');
    }
    _entries[path] = StateEntry(path: path, read: read, write: write, listen: listen, type: type);
  }

  StateEntry _entry(String path) {
    final entry = _entries[path];
    if (entry == null) {
      final firstSegment = path.split('.').first;
      final suggestions = _entries.keys
          .where((p) => p.contains(path) || path.contains(p) || p.split('.').first == firstSegment)
          .take(5)
          .toList();
      throw BridgeException(
        BridgeErrorCode.notFound,
        "no state path '$path'",
        <String, dynamic>{'path': path, if (suggestions.isNotEmpty) 'suggestions': suggestions},
      );
    }
    return entry;
  }

  Object? read(String path) => _entry(path).read();

  void write(String path, Object? value, {required bool allowed}) {
    final entry = _entry(path);
    if (!allowed) {
      throw BridgeException(
        BridgeErrorCode.disabled,
        'state writes are disabled by the bridge configuration (allowStateWrite)',
      );
    }
    final setter = entry.write;
    if (setter == null) {
      throw BridgeException(BridgeErrorCode.unsupported, 'state path $path is read-only');
    }
    setter(value);
  }

  void watch(String path) {
    if (_watchers.containsKey(path)) return;
    final entry = _entry(path);
    final listener = entry.listen;
    if (listener == null) {
      throw BridgeException(BridgeErrorCode.unsupported, 'state path $path does not expose change notifications');
    }
    void onChange() => events.emitState(path, objects.encode(entry.read())!);
    listener(onChange);
    _watchers[path] = onChange;
    events.setWatching('state', true);
  }

  void unwatch(String path) {
    if (_watchers.remove(path) != null) {
      events.setWatching('state', false);
    }
  }

  Map<String, dynamic> snapshot(String label) {
    final values = <String, dynamic>{
      for (final entry in _entries.values) entry.path: objects.encode(entry.read()),
    };
    _snapshots[label] = values;
    return <String, dynamic>{'label': label, 'ts': DateTime.now().toUtc().toIso8601String(), 'values': values};
  }

  List<Map<String, dynamic>> diff(String fromLabel, String toLabel) {
    final from = _snapshots[fromLabel];
    final to = _snapshots[toLabel];
    if (from == null) throw BridgeException(BridgeErrorCode.notFound, "no snapshot '$fromLabel'");
    if (to == null) throw BridgeException(BridgeErrorCode.notFound, "no snapshot '$toLabel'");
    final changes = <Map<String, dynamic>>[];
    final keys = <String>{...from.keys, ...to.keys};
    for (final key in keys) {
      final before = jsonEncode(from[key]);
      final after = jsonEncode(to[key]);
      if (before != after) {
        changes.add(<String, dynamic>{'path': key, 'before': from[key], 'after': to[key]});
      }
    }
    return changes;
  }

  void registerOps(ExtensionRegistrar registrar, {required bool Function() allowWrite}) {
    registrar.register('state.listPaths', (args) async {
      final prefix = args['prefix'] as String?;
      final list = _entries.values
          .where((e) => prefix == null || e.path.startsWith(prefix))
          .map((e) => <String, dynamic>{
                'path': e.path,
                'type': e.type ?? 'dynamic',
                'readable': e.readable,
                'writable': e.writable,
              })
          .toList();
      return <String, dynamic>{'paths': list};
    });
    registrar.register('state.getState', (args) async {
      final path = _requireString(args, 'path');
      final value = objects.encode(_entry(path).read());
      final ref = value is Map<String, dynamic> ? value['\$ref'] : null;
      return <String, dynamic>{
        'path': path,
        'value': value,
        if (ref is String) '\$ref': ref,
      };
    });
    registrar.register('state.setState', (args) async {
      final path = _requireString(args, 'path');
      write(path, args['value'], allowed: allowWrite());
      return <String, dynamic>{'path': path, 'value': objects.encode(_entry(path).read())};
    });
    registrar.register('state.watch', (args) async {
      watch(_requireString(args, 'path'));
      return <String, dynamic>{'watching': true};
    });
    registrar.register('state.unwatch', (args) async {
      unwatch(_requireString(args, 'path'));
      return <String, dynamic>{'watching': false};
    });
    registrar.register('state.snapshot', (args) async {
      return snapshot(_requireString(args, 'label'));
    });
    registrar.register('state.diff', (args) async {
      final changes = diff(_requireString(args, 'fromLabel'), _requireString(args, 'toLabel'));
      return <String, dynamic>{'changes': changes};
    });
  }
}

String _requireString(Map<String, dynamic> args, String name) {
  final value = args[name];
  if (value is! String || value.isEmpty) {
    throw BridgeException(BridgeErrorCode.badRequest, "missing string argument '$name'");
  }
  return value;
}
