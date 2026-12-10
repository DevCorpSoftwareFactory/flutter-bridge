/// The in-app half of flutter-bridge.
///
/// Registers `ext.flutter.bridge.*` service extensions on the Dart VM of a
/// Flutter app so an MCP server / AI agent can inspect and drive it.
///
/// Usage in `main()`:
///
/// ```dart
/// void main() {
///   runApp(const App());
///   if (!kReleaseMode) {
///     FlutterBridge.init(
///       state: StateRegistry()..register('counter', read: () => counter.value),
///       actions: ActionRegistry()..register('increment', (args) => counter.increment()),
///     );
///   }
/// }
/// ```
library;

export 'src/actions/action_registry.dart' show ActionRegistry, BridgeAction;
export 'src/bridge.dart' show FlutterBridge, FlutterBridgeConfig;
export 'src/flows/flow_definition.dart' show FlowDefinition, FlowStep;
export 'src/flows/flow_registry.dart' show FlowRegistry;
export 'src/harness.dart' show UiHarness;
export 'src/net/net_capture.dart' show NetCapture, NetEntry;
export 'src/state/state_registry.dart' show StateRegistry;
export 'src/ui/navigation_observer.dart' show FlutterBridgeNavigatorObserver;
