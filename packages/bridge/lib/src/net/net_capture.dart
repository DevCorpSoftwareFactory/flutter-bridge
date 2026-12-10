import '../core/envelope.dart';
import '../core/event_bus.dart';
import '../core/registrar.dart';

/// One captured HTTP-like exchange.
class NetEntry {
  NetEntry({
    required this.seq,
    required this.ts,
    required this.id,
    required this.method,
    required this.uri,
    this.statusCode,
    this.durationMs,
    this.requestHeaders,
    this.responseHeaders,
    this.requestBody,
    this.responseBody,
    this.redacted = false,
  });

  final int seq;
  final DateTime ts;
  final String id;
  final String method;
  final String uri;
  final int? statusCode;
  final int? durationMs;
  final Map<String, String>? requestHeaders;
  final Map<String, String>? responseHeaders;
  final String? requestBody;
  final String? responseBody;
  final bool redacted;

  Map<String, dynamic> summaryJson() => <String, dynamic>{
        'seq': seq,
        'ts': ts.toUtc().toIso8601String(),
        'id': id,
        'method': method,
        'uri': uri,
        if (statusCode != null) 'status': statusCode,
        if (durationMs != null) 'durationMs': durationMs,
        'bytes': (requestBody?.length ?? 0) + (responseBody?.length ?? 0),
        'redacted': redacted,
      };

  Map<String, dynamic> detailJson({bool includeBody = false}) => <String, dynamic>{
        ...summaryJson(),
        if (requestHeaders != null) 'requestHeaders': requestHeaders,
        if (responseHeaders != null) 'responseHeaders': responseHeaders,
        if (includeBody && requestBody != null) 'requestBody': requestBody,
        if (includeBody && responseBody != null) 'responseBody': responseBody,
      };
}

/// App-side network capture. The app records exchanges from whatever client it
/// uses (http, dio, gRPC, GraphQL) by calling [record]; the bridge stores them
/// and serves them to the agent. Bodies and headers are redacted on read.
///
/// ```dart
/// final net = NetCapture();
/// FlutterBridge.init(net: net);
/// // in an interceptor:
/// net.record(method: 'GET', uri: uri.toString(), statusCode: 200, responseBody: body);
/// ```
class NetCapture {
  NetCapture({this.maxEntries = 500, List<String>? redactPatterns})
      : _patterns = (redactPatterns ?? _defaultRedactions)
            .map((p) => RegExp(p.startsWith('(?i)') ? p.substring(4) : p, caseSensitive: false))
            .toList();

  EventBus? _events;

  void attach(EventBus events) {
    _events = events;
  }

  EventBus get events {
    final value = _events;
    if (value == null) throw StateError('NetCapture is not attached to a FlutterBridge');
    return value;
  }

  static const List<String> _defaultRedactions = <String>[
    r'authorization\s*[:=]\s*[^\r\n]+',
    r'cookie\s*[:=]\s*[^\r\n]+',
    r'set-cookie\s*[:=]\s*[^\r\n]+',
    r'bearer\s+[A-Za-z0-9._~+/=-]+',
  ];

  final int maxEntries;
  List<RegExp> _patterns;

  /// Replaces the redaction patterns (used by core.setConfig). Applied on the
  /// next read; already-stored entries keep their redacted form.
  void setRedactPatterns(List<String> patterns) {
    _patterns = patterns
        .map((p) => RegExp(p.startsWith('(?i)') ? p.substring(4) : p, caseSensitive: false))
        .toList();
  }

  final List<NetEntry> _entries = <NetEntry>[];
  int _seq = 0;
  int _ids = 0;
  bool _watching = false;

  bool get watching => _watching;

  String redact(String text) {
    var out = text;
    for (final pattern in _patterns) {
      out = out.replaceAll(pattern, '<redacted>');
    }
    return out;
  }

  Map<String, String>? _redactHeaders(Map<String, String>? headers) {
    if (headers == null) return null;
    final out = <String, String>{};
    for (final entry in headers.entries) {
      final name = entry.key.toLowerCase();
      out[entry.key] = name == 'authorization' || name == 'cookie' ? '<redacted>' : redact(entry.value);
    }
    return out;
  }

  /// Records an exchange and returns its entry (kept up to [maxEntries]).
  NetEntry record({
    required String method,
    required String uri,
    int? statusCode,
    Duration? duration,
    Map<String, String>? requestHeaders,
    Map<String, String>? responseHeaders,
    String? requestBody,
    String? responseBody,
  }) {
    final entry = NetEntry(
      seq: ++_seq,
      ts: DateTime.now(),
      id: 'req_${++_ids}',
      method: method.toUpperCase(),
      uri: uri,
      statusCode: statusCode,
      durationMs: duration?.inMilliseconds,
      requestHeaders: _redactHeaders(requestHeaders),
      responseHeaders: _redactHeaders(responseHeaders),
      requestBody: requestBody == null ? null : redact(requestBody),
      responseBody: responseBody == null ? null : redact(responseBody),
      redacted: true,
    );
    _entries.add(entry);
    if (_entries.length > maxEntries) _entries.removeAt(0);
    if (_watching) events.emit('net', entry.summaryJson());
    return entry;
  }

  int clear() {
    final cleared = _entries.length;
    _entries.clear();
    return cleared;
  }

  NetEntry? byId(String id) {
    for (final entry in _entries) {
      if (entry.id == id) return entry;
    }
    return null;
  }

  List<NetEntry> list({int? sinceSeq, int? limit}) {
    var items = _entries.where((e) => sinceSeq == null || e.seq > sinceSeq).toList();
    final max = limit ?? 100;
    if (items.length > max) items = items.sublist(items.length - max);
    return items;
  }

  bool setWatching(bool watching) {
    _watching = watching;
    events.setWatching('net', watching);
    return watching;
  }

  void registerOps(ExtensionRegistrar registrar) {
    registrar.register('net.watch', (args) async => <String, dynamic>{'watching': setWatching(true)});
    registrar.register('net.unwatch', (args) async => <String, dynamic>{'watching': setWatching(false)});
    registrar.register('net.getRequests', (args) async {
      final entries = list(sinceSeq: args['sinceSeq'] as int?, limit: args['limit'] as int?);
      return <String, dynamic>{
        'entries': [for (final e in entries) e.summaryJson()],
        'nextSeq': _seq,
      };
    });
    registrar.register('net.getRequest', (args) async {
      final id = args['id'];
      if (id is! String) throw BridgeException(BridgeErrorCode.badRequest, "missing string argument 'id'");
      final entry = byId(id);
      if (entry == null) throw BridgeException(BridgeErrorCode.notFound, "no request '$id'");
      return entry.detailJson(includeBody: args['includeBody'] == true);
    });
    registrar.register('net.clear', (args) async => <String, dynamic>{'cleared': clear()});
  }
}
