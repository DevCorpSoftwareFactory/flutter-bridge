import 'dart:async';
import 'dart:developer' as developer;

import '../core/envelope.dart';
import '../core/registrar.dart';

typedef BridgeAction = FutureOr<Object?> Function(Map<String, dynamic> args);

class _RegisteredAction {
  _RegisteredAction(this.name, this.run, this.description, this.argsSchema);

  final String name;
  final BridgeAction run;
  final String? description;
  final Map<String, dynamic>? argsSchema;
}

/// Registry of app-level actions an agent can invoke (`actions.runAction`).
class ActionRegistry {
  final Map<String, _RegisteredAction> _actions = <String, _RegisteredAction>{};

  Iterable<String> get names => _actions.keys;

  void register(String name, BridgeAction action, {String? description, Map<String, dynamic>? argsSchema}) {
    if (_actions.containsKey(name)) {
      throw BridgeException(BridgeErrorCode.conflict, "action '$name' is already registered");
    }
    _actions[name] = _RegisteredAction(name, action, description, argsSchema);
  }

  Future<Object?> run(String name, Map<String, dynamic> args) async {
    final action = _actions[name];
    if (action == null) {
      throw BridgeException(
        BridgeErrorCode.notFound,
        "no action '$name'",
        <String, dynamic>{'registered': _actions.keys.toList()},
      );
    }
    developer.Timeline.startSync('flutter-bridge action=$name');
    try {
      return await action.run(args);
    } finally {
      developer.Timeline.finishSync();
    }
  }

  void registerOps(ExtensionRegistrar registrar, {required bool Function() allowRun}) {
    registrar.register('actions.listActions', (args) async {
      return <String, dynamic>{
        'actions': [
          for (final a in _actions.values)
            <String, dynamic>{
              'name': a.name,
              if (a.description != null) 'description': a.description,
              'argsSchema': a.argsSchema ?? <String, dynamic>{'type': 'object'},
            },
        ],
      };
    });
    registrar.register('actions.runAction', (args) async {
      final name = args['name'];
      if (name is! String || name.isEmpty) {
        throw BridgeException(BridgeErrorCode.badRequest, "missing string argument 'name'");
      }
      if (!allowRun()) {
        throw BridgeException(BridgeErrorCode.disabled, 'action execution is only enabled in debug mode');
      }
      final actionArgs = (args['args'] as Map<String, dynamic>?) ?? <String, dynamic>{};
      final stopwatch = Stopwatch()..start();
      try {
        final result = await run(name, actionArgs);
        return <String, dynamic>{
          'name': name,
          'result': _jsonSafe(result),
          'durationMs': stopwatch.elapsedMilliseconds,
          'timelineTag': 'flutter-bridge action=$name',
        };
      } catch (error) {
        throw BridgeException(BridgeErrorCode.internal, "action '$name' threw: $error", <String, dynamic>{
          'action': name,
          'error': error.toString(),
        });
      }
    });
  }
}

Object? _jsonSafe(Object? value) {
  if (value == null || value is num || value is bool || value is String) return value;
  if (value is Map || value is List) return value;
  return value.toString();
}
