import 'package:yaml/yaml.dart';

import '../core/envelope.dart';

/// One step of a flow: a type (`tap`, `expect`, `delay`…) and its arguments.
class FlowStep {
  FlowStep(this.type, this.args);

  final String type;
  final Map<String, dynamic> args;

  Map<String, dynamic> toJson() => <String, dynamic>{'type': type, 'args': args};
}

/// A named, reproducible sequence of UI / state / action steps.
class FlowDefinition {
  FlowDefinition({
    required this.name,
    this.description,
    required this.steps,
    this.paramsSchema,
  });

  final String name;
  final String? description;
  final List<FlowStep> steps;
  final Map<String, dynamic>? paramsSchema;

  static const Set<String> supportedStepTypes = <String>{
    'tap',
    'long_press',
    'drag',
    'scroll',
    'enter_text',
    'press_key',
    'navigate',
    'wait_until',
    'expect',
    'expect_state',
    'run_action',
    'set_state',
    'snapshot',
    'screenshot',
    'log',
    'delay',
  };

  /// Parses the YAML flow format from docs/BRIDGE_PROTOCOL.md §7.8:
  ///
  /// ```yaml
  /// name: checkout
  /// steps:
  ///   - tap: { text: "Add to cart" }
  ///   - expect_state: { path: cart.items, equals: [] }
  /// ```
  factory FlowDefinition.fromYaml(String source, {String? origin}) {
    final dynamic doc;
    try {
      doc = loadYaml(source);
    } on YamlException catch (e) {
      throw BridgeException(BridgeErrorCode.badRequest, 'invalid flow YAML${origin == null ? '' : ' in $origin'}: ${e.message}');
    }
    return FlowDefinition.fromJson(_toJsonMap(doc), origin: origin);
  }

  factory FlowDefinition.fromJson(Map<String, dynamic> json, {String? origin}) {
    final name = json['name'];
    if (name is! String || name.isEmpty) {
      throw BridgeException(BridgeErrorCode.badRequest, 'flow requires a non-empty name${origin == null ? '' : ' ($origin)'}');
    }
    final rawSteps = json['steps'];
    if (rawSteps is! List || rawSteps.isEmpty) {
      throw BridgeException(BridgeErrorCode.badRequest, "flow '$name' requires a non-empty steps list");
    }
    final steps = <FlowStep>[];
    for (var i = 0; i < rawSteps.length; i++) {
      final raw = rawSteps[i];
      if (raw is! Map || raw.length != 1) {
        throw BridgeException(BridgeErrorCode.badRequest, "flow '$name' step $i must be a single-key map {type: args}");
      }
      final type = raw.keys.first.toString();
      if (!supportedStepTypes.contains(type)) {
        throw BridgeException(
          BridgeErrorCode.badRequest,
          "flow '$name' step $i uses unknown type '$type'",
          <String, dynamic>{'supported': supportedStepTypes.toList()..sort()},
        );
      }
      final args = raw.values.first;
      steps.add(FlowStep(type, args == null ? <String, dynamic>{} : _toJsonMap(args)));
    }
    return FlowDefinition(
      name: name,
      description: json['description'] as String?,
      steps: steps,
      paramsSchema: json['params'] == null ? null : _toJsonMap(json['params']!),
    );
  }

  Map<String, dynamic> toJson() => <String, dynamic>{
        'name': name,
        if (description != null) 'description': description,
        'steps': steps.length,
        if (paramsSchema != null) 'paramsSchema': paramsSchema,
      };
}

Map<String, dynamic> _toJsonMap(Object? value) {
  if (value is Map) {
    return <String, dynamic>{
      for (final entry in value.entries) entry.key.toString(): _toPlain(entry.value),
    };
  }
  throw BridgeException(BridgeErrorCode.badRequest, 'expected a map, got ${value.runtimeType}');
}

Object? _toPlain(Object? value) {
  if (value is Map) {
    return <String, dynamic>{
      for (final entry in value.entries) entry.key.toString(): _toPlain(entry.value),
    };
  }
  if (value is List) return [for (final item in value) _toPlain(item)];
  return value;
}
