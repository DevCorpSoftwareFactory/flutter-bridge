import 'dart:convert';

/// Protocol version implemented by this package.
const String bridgeProtocolVersion = '1.0.0';

/// Package version.
const String bridgePackageVersion = '0.1.0';

/// Error codes shared with docs/BRIDGE_PROTOCOL.md.
abstract final class BridgeErrorCode {
  static const badRequest = 'BAD_REQUEST';
  static const notFound = 'NOT_FOUND';
  static const conflict = 'CONFLICT';
  static const unsupported = 'UNSUPPORTED';
  static const disabled = 'DISABLED';
  static const unauthorized = 'UNAUTHORIZED';
  static const targetAmbiguous = 'TARGET_AMBIGUOUS';
  static const timeout = 'TIMEOUT';
  static const expectationFailed = 'EXPECTATION_FAILED';
  static const internal = 'INTERNAL';
}

/// A structured bridge error. The registrar turns it into an `ok: false`
/// envelope; anything else becomes `INTERNAL`.
class BridgeException implements Exception {
  BridgeException(this.code, this.message, [this.details]);

  final String code;
  final String message;
  final Map<String, dynamic>? details;

  @override
  String toString() => '$code: $message${details == null ? '' : ' $details'}';
}

/// Decodes the `payload` parameter of a service extension call.
Map<String, dynamic> decodePayload(Map<String, String> parameters, {required String op}) {
  final raw = parameters['payload'];
  if (raw == null || raw.isEmpty) return const {'v': 1, 'args': <String, dynamic>{}};
  try {
    final decoded = jsonDecode(raw);
    if (decoded is! Map<String, dynamic>) {
      throw BridgeException(BridgeErrorCode.badRequest, 'payload must be a JSON object');
    }
    return decoded;
  } on FormatException catch (e) {
    throw BridgeException(BridgeErrorCode.badRequest, 'invalid JSON payload for $op: ${e.message}');
  }
}

Map<String, dynamic> payloadArgs(Map<String, dynamic> payload) {
  final args = payload['args'];
  if (args == null) return <String, dynamic>{};
  if (args is! Map<String, dynamic>) {
    throw BridgeException(BridgeErrorCode.badRequest, 'payload.args must be a JSON object');
  }
  return args;
}

String? payloadId(Map<String, dynamic> payload) => payload['id'] as String?;

Map<String, dynamic> encodeSuccess(Map<String, dynamic> data, {String? id, Map<String, dynamic>? meta}) {
  return <String, dynamic>{
    'result': jsonEncode(<String, dynamic>{
      'v': 1,
      if (id != null) 'id': id,
      'ok': true,
      'data': data,
      if (meta != null) 'meta': meta,
    }),
  };
}

Map<String, dynamic> encodeFailure(Object error, {String? id, StackTrace? stack}) {
  final String code;
  final String message;
  Map<String, dynamic>? details;
  if (error is BridgeException) {
    code = error.code;
    message = error.message;
    details = error.details;
  } else {
    code = BridgeErrorCode.internal;
    message = error.toString();
    // Protocol §5: INTERNAL details include the stack of the unexpected error.
    if (stack != null) {
      details = <String, dynamic>{'stack': stack.toString()};
    }
  }
  return <String, dynamic>{
    'result': jsonEncode(<String, dynamic>{
      'v': 1,
      if (id != null) 'id': id,
      'ok': false,
      'error': <String, dynamic>{
        'code': code,
        'message': message,
        if (details != null) 'details': details,
      },
    }),
  };
}
