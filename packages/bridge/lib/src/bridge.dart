import 'dart:convert';
import 'dart:io' show Platform;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import 'actions/action_registry.dart';
import 'core/envelope.dart';
import 'core/event_bus.dart';
import 'core/object_store.dart';
import 'core/registrar.dart';
import 'flows/flow_engine.dart';
import 'flows/flow_registry.dart';
import 'frames/frame_stats.dart';
import 'harness.dart';
import 'logs/log_capture.dart';
import 'net/net_capture.dart';
import 'screen/screen_capture.dart';
import 'state/state_registry.dart';
import 'ui/navigation_observer.dart';
import 'ui/ui_driver.dart';

/// Configuration of the in-app bridge.
class FlutterBridgeConfig {
  FlutterBridgeConfig({
    this.logBuffer = 10000,
    this.maxScreenshotPixels = 4000000,
    this.maxObjectGroups = 200,
    this.allowStateWrite = false,
    this.redactPatterns,
    this.authToken,
    this.appName,
    this.packageName,
    this.version,
    this.device,
    this.flutterVersion,
  });

  int logBuffer;
  int maxScreenshotPixels;
  int maxObjectGroups;

  /// Whether `state.setState` (and flow `set_state`) may mutate app state.
  /// The MCP server also requires BRIDGE_ALLOW_STATE_WRITE on its side.
  bool allowStateWrite;

  /// Extra redaction regexes for logs and captured network data.
  List<String>? redactPatterns;

  /// Optional shared secret. When set, every op must carry the same value in
  /// the payload's `token` field or it fails with `UNAUTHORIZED`. Defense in
  /// depth on a shared machine; the VM service itself stays loopback-only.
  String? authToken;

  String? appName;
  String? packageName;
  String? version;

  /// Device the app runs on (e.g. "Windows desktop", "emulator-5554");
  /// reported by `core.getAppInfo` when set.
  String? device;

  /// Reported by `core.ping`; the app's Flutter version is not available at
  /// runtime, so the app can pass it here.
  String? flutterVersion;
}

/// Entry point of the in-app bridge.
///
/// Call [init] once after `runApp` (debug/profile only). In release builds
/// every method is a no-op and no service extension is registered.
class FlutterBridge {
  FlutterBridge._(this.config) : navigatorObserver = FlutterBridgeNavigatorObserver();

  final FlutterBridgeConfig config;
  final FlutterBridgeNavigatorObserver navigatorObserver;

  static FlutterBridge? _instance;

  static FlutterBridge get instance {
    final value = _instance;
    if (value == null) {
      throw StateError('FlutterBridge.init() has not been called');
    }
    return value;
  }

  static bool get isInitialized => _instance != null;

  bool _enabled = false;
  ObjectStore? _objects;
  EventBus? _events;
  LogCapture? _logs;
  NetCapture? _net;
  ExtensionRegistrar? _registrar;
  UiDriver? _ui;
  ScreenCapture? _screen;
  FrameStats? _frames;

  /// Initializes the bridge. Idempotent: later calls return the same instance.
  ///
  /// [state], [actions], [flows] and [net] are optional; each enables its
  /// capability. [routeProvider] lets the app report its route (e.g. go_router
  /// location); [navigationHandler] implements `ui.navigate`; [harness] routes
  /// UI interaction through a WidgetTester in integration tests.
  static FlutterBridge init({
    StateRegistry? state,
    ActionRegistry? actions,
    FlowRegistry? flows,
    NetCapture? net,
    FlutterBridgeConfig? config,
    String? Function()? routeProvider,
    NavigationHandler? navigationHandler,
    GlobalKey<NavigatorState>? navigatorKey,
    UiHarness? harness,
  }) {
    final existing = _instance;
    if (existing != null) return existing;
    WidgetsFlutterBinding.ensureInitialized();
    final bridge = FlutterBridge._(config ?? FlutterBridgeConfig());
    _instance = bridge;
    if (!kReleaseMode) {
      bridge._install(
        state: state,
        actions: actions,
        flows: flows,
        net: net,
        routeProvider: routeProvider,
        navigationHandler: navigationHandler,
        navigatorKey: navigatorKey,
        harness: harness,
      );
    }
    return bridge;
  }

  void _install({
    StateRegistry? state,
    ActionRegistry? actions,
    FlowRegistry? flows,
    NetCapture? net,
    String? Function()? routeProvider,
    NavigationHandler? navigationHandler,
    GlobalKey<NavigatorState>? navigatorKey,
    UiHarness? harness,
  }) {
    _enabled = true;
    final objects = ObjectStore(maxGroups: config.maxObjectGroups);
    final events = EventBus();
    _objects = objects;
    _events = events;

    final logs = LogCapture(capacity: config.logBuffer, events: events, objects: objects);
    _net = net;
    _configureRedaction(logs, net, config.redactPatterns);
    logs.install();
    _logs = logs;

    final ui = UiDriver(
      navigatorObserver: navigatorObserver,
      routeProvider: routeProvider,
      navigationHandler: navigationHandler,
      navigatorKey: navigatorKey,
      harness: harness,
    );
    _ui = ui;

    final screen = ScreenCapture(maxScreenshotPixels: config.maxScreenshotPixels);
    _screen = screen;

    final frames = FrameStats(events: events)..install();
    _frames = frames;

    final capabilities = <String>{'logs', 'objects', 'screen', 'frames'};
    // UI interaction ops are debug-gated, so the capability is only advertised
    // when they can actually run.
    if (kDebugMode) capabilities.add('ui');
    final registrar = ExtensionRegistrar(capabilities: capabilities, authToken: config.authToken);
    _registrar = registrar;

    _registerCoreOps(registrar, ui, objects, logs);

    if (state != null) {
      state.attach(objects: objects, events: events);
      state.registerOps(registrar, allowWrite: () => config.allowStateWrite && kDebugMode);
      capabilities.add('state.read');
      // Writing must be allowed by config and possible for at least one path.
      if (kDebugMode && config.allowStateWrite && state.hasWritable) {
        capabilities.add('state.write');
      }
    }
    if (actions != null) {
      actions.registerOps(registrar, allowRun: () => kDebugMode);
      capabilities.add('actions');
    }
    if (flows != null) {
      final engine = FlowEngine(
        registry: flows,
        ui: ui,
        events: events,
        logs: logs,
        screen: screen,
        objects: objects,
        state: state,
        actions: actions,
        allowStateWrite: () => config.allowStateWrite && kDebugMode,
      );
      engine.registerOps(registrar);
      capabilities.add('flows');
    }
    if (net != null) {
      net.attach(events);
      net.registerOps(registrar);
      capabilities.add('net');
    }

    ui.registerOps(registrar, allowInteract: () => kDebugMode);
    screen.registerOps(registrar);
    frames.registerOps(registrar);

    registrar.install();
  }

  /// Applies redaction patterns to the log capture and network capture. Both
  /// are optional so a caller can update one without the other; the network
  /// patterns are applied even when no log capture is present.
  void _configureRedaction(LogCapture? logs, NetCapture? net, List<String>? patterns) {
    if (patterns == null || patterns.isEmpty) return;
    final regexes = patterns
        .map((p) => RegExp(p.startsWith('(?i)') ? p.substring(4) : p, caseSensitive: false))
        .toList();
    logs?.redact = (text) {
      var out = text;
      for (final pattern in regexes) {
        out = out.replaceAll(pattern, '<redacted>');
      }
      return out;
    };
    net?.setRedactPatterns(patterns);
  }

  void _registerCoreOps(
    ExtensionRegistrar registrar,
    UiDriver ui,
    ObjectStore objects,
    LogCapture logs,
  ) {
    registrar.register('core.ping', (args) async {
      final caps = _registrar?.capabilities ?? <String>{};
      return <String, dynamic>{
        'protocol': bridgeProtocolVersion,
        'bridge': bridgePackageVersion,
        'dart': Platform.version,
        if (config.flutterVersion != null) 'flutter': config.flutterVersion,
        'mode': kDebugMode ? 'debug' : (kProfileMode ? 'profile' : 'release'),
        'capabilities': caps.toList()..sort(),
        'limits': <String, dynamic>{
          'logBuffer': logs.capacity,
          'maxTreeDepth': 64,
          'maxPayloadBytes': 1048576,
        },
      };
    });

    registrar.register('core.getAppInfo', (args) async {
      final lifecycle = ui.lifecycleInfo();
      final media = MediaQueryData.fromView(WidgetsBinding.instance.platformDispatcher.views.first);
      return <String, dynamic>{
        if (config.appName != null) 'appName': config.appName,
        if (config.packageName != null) 'packageName': config.packageName,
        if (config.version != null) 'version': config.version,
        'buildMode': kDebugMode ? 'debug' : (kProfileMode ? 'profile' : 'release'),
        'platform': Platform.operatingSystem,
        if (config.device != null) 'device': config.device,
        'locale': lifecycle['locale'],
        'themeMode': lifecycle['themeMode'],
        'lifecycleState': lifecycle['state'],
        'textScale': media.textScaler.scale(1.0),
        'route': ui.currentRoute,
        'routeStack': ui.routeStack,
      };
    });

    registrar.register('core.setConfig', (args) async {
      final applied = <String>[];
      final redact = args['redact'];
      if (redact is List) {
        final patterns = redact.map((e) => e.toString()).toList();
        config.redactPatterns = patterns;
        _configureRedaction(logs, _net, patterns);
        applied.add('redact');
      }
      final logBuffer = args['logBuffer'];
      if (logBuffer is int && logBuffer > 0) {
        config.logBuffer = logBuffer;
        logs.setCapacity(logBuffer);
        applied.add('logBuffer');
      }
      final maxPixels = args['maxScreenshotPixels'];
      if (maxPixels is int && maxPixels > 0) {
        config.maxScreenshotPixels = maxPixels;
        _screen?.maxScreenshotPixels = maxPixels;
        applied.add('maxScreenshotPixels');
      }
      return <String, dynamic>{'applied': applied};
    });

    registrar.register('objects.dispose', (args) async {
      final ids = (args['ids'] as List?)?.map((e) => e.toString()).toList() ?? const <String>[];
      final group = args['group'] as String?;
      return <String, dynamic>{'disposed': objects.dispose(ids, group: group)};
    });

    registrar.register('logs.getLogs', (args) async {
      final entries = logs.query(
        sinceSeq: args['sinceSeq'] as int?,
        level: args['level'] as String?,
        tags: (args['tags'] as List?)?.map((e) => e.toString()).toList(),
        regex: args['regex'] as String?,
        limit: args['limit'] as int?,
      );
      return <String, dynamic>{
        'entries': [for (final e in entries) e.toJson()],
        'nextSeq': logs.nextSeq,
      };
    });
    registrar.register('logs.clearLogs', (args) async => <String, dynamic>{'cleared': logs.clear()});
    registrar.register('logs.watch', (args) async => <String, dynamic>{'watching': logs.setWatching(true)});
    registrar.register('logs.unwatch', (args) async => <String, dynamic>{'watching': logs.setWatching(false)});
  }

  /// Appends a structured log visible to the agent (`logs_tail`).
  static void log(String tag, String message, {String level = 'info'}) {
    final bridge = _instance;
    final logs = bridge?._logs;
    if (logs == null || !bridge!._enabled) return;
    final parsed = BridgeLogLevel.values.firstWhere(
      (l) => l.name == level,
      orElse: () => BridgeLogLevel.info,
    );
    logs.add(parsed, tag, message);
  }

  /// Accessors used by ops and tests.
  ObjectStore get objectStore => _objects ?? (throw StateError('bridge is not enabled'));
  EventBus get events => _events ?? (throw StateError('bridge is not enabled'));
  LogCapture get logs => _logs ?? (throw StateError('bridge is not enabled'));
  ExtensionRegistrar get registrar => _registrar ?? (throw StateError('bridge is not enabled'));
  UiDriver get ui => _ui ?? (throw StateError('bridge is not enabled'));
  ScreenCapture get screen => _screen ?? (throw StateError('bridge is not enabled'));
  FrameStats get frames => _frames ?? (throw StateError('bridge is not enabled'));

  /// The full registration map, useful to assert what a bridge exposes.
  Map<String, String> describeOps() => <String, String>{
        for (final entry in registrar.ops.entries) 'ext.flutter.bridge.${entry.key}': entry.key,
      };

  /// Decodes a response produced by the registrar (used by tests).
  static Map<String, dynamic> decodeEnvelope(Map<String, dynamic> response) {
    final raw = response['result'];
    if (raw is! String) return <String, dynamic>{'ok': false, 'error': 'no result string'};
    return jsonDecode(raw) as Map<String, dynamic>;
  }
}
