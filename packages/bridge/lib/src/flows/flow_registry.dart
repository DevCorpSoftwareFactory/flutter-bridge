import 'package:flutter/services.dart';

import '../core/envelope.dart';
import 'flow_definition.dart';

/// Holds the flow definitions available to the bridge, registered in Dart or
/// loaded from YAML assets.
class FlowRegistry {
  final Map<String, FlowDefinition> _flows = <String, FlowDefinition>{};

  Iterable<FlowDefinition> get flows => _flows.values;

  FlowDefinition? operator [](String name) => _flows[name];

  void register(FlowDefinition flow) {
    if (_flows.containsKey(flow.name)) {
      throw BridgeException(BridgeErrorCode.conflict, "flow '${flow.name}' is already registered");
    }
    _flows[flow.name] = flow;
  }

  void registerYaml(String source, {String? origin}) => register(FlowDefinition.fromYaml(source, origin: origin));

  /// Loads every `.yaml`/`.yml` flow listed in [assetPaths] (declared in the
  /// app's pubspec under `flutter: assets:`).
  Future<void> loadFromAssets(List<String> assetPaths) async {
    for (final path in assetPaths) {
      final source = await rootBundle.loadString(path);
      registerYaml(source, origin: path);
    }
  }
}
