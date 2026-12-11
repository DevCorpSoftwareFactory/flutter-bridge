import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';

import 'envelope.dart';

typedef BridgeOpHandler = FutureOr<Map<String, dynamic>> Function(Map<String, dynamic> args);

/// Registers bridge ops as Flutter service extensions.
///
/// [registerServiceExtension] prefixes `ext.flutter.`, so an op named
/// `core.ping` becomes the VM RPC `ext.flutter.bridge.core.ping`.
///
/// When [authToken] is set, every op (including `core.ping`) requires the same
/// value in the payload's `token` field and answers `UNAUTHORIZED` otherwise.
/// The check runs before the handler, so an op cannot reveal app data to an
/// unauthenticated caller.
class ExtensionRegistrar {
  ExtensionRegistrar({required this.capabilities, this.authToken});

  final Set<String> capabilities;

  /// Shared secret configured by [FlutterBridgeConfig.authToken]; null means
  /// the bridge is unauthenticated (loopback-only default).
  final String? authToken;
  final Map<String, BridgeOpHandler> _ops = <String, BridgeOpHandler>{};
  bool _installed = false;

  Map<String, BridgeOpHandler> get ops => Map.unmodifiable(_ops);

  void register(String name, BridgeOpHandler handler) {
    if (_ops.containsKey(name)) {
      throw BridgeException(BridgeErrorCode.conflict, 'bridge op $name is already registered');
    }
    _ops[name] = handler;
  }

  bool has(String name) => _ops.containsKey(name);

  /// Installs every registered op as a service extension. No-op in release.
  void install() {
    if (kReleaseMode || _installed) return;
    _installed = true;
    for (final name in _ops.keys) {
      // ignore: invalid_use_of_protected_member
      WidgetsBinding.instance.registerServiceExtension(
        name: 'bridge.$name',
        callback: (parameters) => invoke(name, parameters),
      );
    }
  }

  /// Runs one op with raw VM parameters and returns the response map, exactly
  /// as the VM service extension callback does. Exposed for tests and for
  /// hosts that dispatch ops themselves.
  Future<Map<String, dynamic>> invoke(String name, Map<String, String> parameters) async {
    final handler = _ops[name];
    final Map<String, dynamic> payload;
    try {
      payload = decodePayload(parameters, op: name);
    } on BridgeException catch (e) {
      return encodeFailure(e);
    }
    final id = payloadId(payload);
    // Authentication precedes dispatch and op lookup: a wrong token gets the
    // same UNAUTHORIZED answer for every op, so it cannot be used to probe
    // which ops exist or what they return.
    final expected = authToken;
    if (expected != null && payload['token'] != expected) {
      return encodeFailure(
        BridgeException(
          BridgeErrorCode.unauthorized,
          'bridge auth token missing or invalid; set FlutterBridgeConfig.authToken to the server BRIDGE_AUTH_TOKEN value',
        ),
        id: id,
      );
    }
    if (handler == null) {
      return encodeFailure(BridgeException(BridgeErrorCode.notFound, 'unknown bridge op $name'));
    }
    final stopwatch = Stopwatch()..start();
    try {
      final data = await handler(payloadArgs(payload));
      // Protocol §2: every successful response carries `meta.elapsedMs`.
      return encodeSuccess(data, id: id, meta: <String, dynamic>{'elapsedMs': stopwatch.elapsedMilliseconds});
    } catch (error, stack) {
      if (kDebugMode && error is! BridgeException) {
        debugPrint('flutter_dev_bridge: $name failed: $error\n$stack');
      }
      return encodeFailure(error, id: id, stack: stack);
    }
  }
}
