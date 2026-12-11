import 'dart:collection';

import 'package:flutter/foundation.dart';

import '../core/event_bus.dart';
import '../core/object_store.dart';

enum BridgeLogLevel { trace, debug, info, warn, error, fatal }

/// Structured log entry captured inside the app.
class BridgeLogEntry {
  BridgeLogEntry({
    required this.seq,
    required this.ts,
    required this.level,
    required this.tag,
    required this.message,
    this.error,
    this.stack,
  });

  final int seq;
  final DateTime ts;
  final BridgeLogLevel level;
  final String tag;
  final String message;
  final String? error;
  final String? stack;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'seq': seq,
        'ts': ts.toUtc().toIso8601String(),
        'level': level.name,
        'tag': tag,
        'message': message,
        if (error != null) 'error': error,
        if (stack != null) 'stack': stack,
      };
}

/// Ring buffer of app logs with sequence cursors, plus interception of
/// Flutter's own logging and error channels.
class LogCapture {
  LogCapture({
    int capacity = 10000,
    required this.events,
    required this.objects,
  }) : _capacity = capacity;

  int _capacity;
  int get capacity => _capacity;

  /// Optional text redactor applied before entries are stored.
  String Function(String text)? redact;

  void setCapacity(int value) {
    _capacity = value;
    while (_entries.length > _capacity) {
      _entries.removeFirst();
    }
  }

  final EventBus events;
  final ObjectStore objects;

  final Queue<BridgeLogEntry> _entries = Queue<BridgeLogEntry>();
  int _seq = 0;
  bool _watching = false;

  DebugPrintCallback? _originalDebugPrint;
  FlutterExceptionHandler? _originalFlutterError;
  bool Function(Object error, StackTrace stack)? _originalPlatformError;
  bool _installed = false;

  int get nextSeq => _seq;
  int get length => _entries.length;

  void install() {
    if (_installed) return;
    _installed = true;

    _originalDebugPrint = debugPrint;
    debugPrint = (String? message, {int? wrapWidth}) {
      if (message != null && message.isNotEmpty) {
        add(BridgeLogLevel.info, 'print', message);
      }
      _originalDebugPrint?.call(message, wrapWidth: wrapWidth);
    };

    _originalFlutterError = FlutterError.onError;
    FlutterError.onError = (details) {
      add(
        BridgeLogLevel.error,
        'flutter',
        details.exceptionAsString(),
        error: details.exceptionAsString(),
        stack: details.stack?.toString(),
      );
      _originalFlutterError?.call(details);
    };

    _originalPlatformError = PlatformDispatcher.instance.onError;
    PlatformDispatcher.instance.onError = (error, stack) {
      add(BridgeLogLevel.fatal, 'platform', error.toString(), error: error.toString(), stack: stack.toString());
      return _originalPlatformError?.call(error, stack) ?? false;
    };
  }

  void uninstall() {
    if (!_installed) return;
    _installed = false;
    if (_originalDebugPrint != null) debugPrint = _originalDebugPrint!;
    FlutterError.onError = _originalFlutterError;
    PlatformDispatcher.instance.onError = _originalPlatformError;
  }

  BridgeLogEntry add(
    BridgeLogLevel level,
    String tag,
    String message, {
    String? error,
    String? stack,
  }) {
    final redactText = redact;
    final safeMessage = redactText == null ? message : redactText(message);
    final safeError = error == null || redactText == null ? error : redactText(error);
    final entry = BridgeLogEntry(
      seq: ++_seq,
      ts: DateTime.now(),
      level: level,
      tag: tag,
      message: safeMessage,
      error: safeError,
      stack: stack,
    );
    _entries.addLast(entry);
    while (_entries.length > _capacity) {
      _entries.removeFirst();
    }
    if (_watching) events.emitLog(entry.toJson());
    return entry;
  }

  bool setWatching(bool watching) {
    _watching = watching;
    events.setWatching('log', watching);
    return watching;
  }

  int clear() {
    final cleared = _entries.length;
    _entries.clear();
    return cleared;
  }

  /// Sequence ids of the entries captured after [afterSeq], oldest first,
  /// capped to the newest [limit]. Flow steps use it to report exactly which
  /// log entries they produced.
  List<int> seqsSince(int afterSeq, {int limit = 100}) {
    final seqs = <int>[
      for (final entry in _entries)
        if (entry.seq > afterSeq) entry.seq,
    ];
    if (limit > 0 && seqs.length > limit) return seqs.sublist(seqs.length - limit);
    return seqs;
  }

  List<BridgeLogEntry> query({
    int? sinceSeq,
    String? level,
    List<String>? tags,
    String? regex,
    int? limit,
  }) {
    final minLevel = level == null ? -1 : BridgeLogLevel.values.indexWhere((l) => l.name == level);
    final tagSet = tags == null || tags.isEmpty ? null : tags.toSet();
    final pattern = regex == null || regex.isEmpty ? null : RegExp(regex, caseSensitive: false);
    var items = _entries.where((e) {
      if (sinceSeq != null && e.seq <= sinceSeq) return false;
      if (minLevel >= 0 && e.level.index < minLevel) return false;
      if (tagSet != null && !tagSet.contains(e.tag)) return false;
      if (pattern != null && !pattern.hasMatch(e.message) && !(pattern.hasMatch(e.error ?? ''))) return false;
      return true;
    }).toList();
    final max = limit == null || limit <= 0 ? 500 : limit;
    if (items.length > max) items = items.sublist(items.length - max);
    return items;
  }
}
