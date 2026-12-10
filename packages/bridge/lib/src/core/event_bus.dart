import 'dart:developer' as developer;

/// Push channel from the app to the client: events posted with
/// `developer.postEvent` arrive on the VM `Extension` stream with
/// `extensionKind == 'ext.flutter.bridge.event'`.
class EventBus {
  /// Event type to active watcher count. Nothing is posted for a type with no
  /// watchers, so the bridge costs nothing when idle.
  final Map<String, int> _watchers = <String, int>{};
  int _seq = 0;

  static const String eventKind = 'ext.flutter.bridge.event';

  int get seq => _seq;

  bool watching(String type) => (_watchers[type] ?? 0) > 0;

  void setWatching(String type, bool watching) {
    final current = _watchers[type] ?? 0;
    final next = watching ? current + 1 : (current > 0 ? current - 1 : 0);
    if (next == 0) {
      _watchers.remove(type);
    } else {
      _watchers[type] = next;
    }
  }

  bool clearWatch(String type) {
    final had = (_watchers[type] ?? 0) > 0;
    _watchers.remove(type);
    return had;
  }

  /// Emits an event if [force] is true or someone watches [type].
  void emit(String type, Map<String, dynamic> payload, {String? group, bool force = false}) {
    if (!force && !watching(type)) return;
    developer.postEvent(eventKind, <String, dynamic>{
      'type': type,
      'seq': ++_seq,
      'ts': DateTime.now().toUtc().toIso8601String(),
      if (group != null) 'group': group,
      'payload': payload,
    });
  }

  void emitLog(Map<String, dynamic> entry) => emit('log', entry);

  void emitState(String path, Object? value) => emit('state', <String, dynamic>{'path': path, 'value': value});
}
