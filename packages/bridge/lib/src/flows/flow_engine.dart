import 'dart:async';
import 'dart:convert';
import 'dart:developer' as developer;

import 'package:flutter/widgets.dart';

import '../actions/action_registry.dart';
import '../core/envelope.dart';
import '../core/event_bus.dart';
import '../core/object_store.dart';
import '../core/registrar.dart';
import '../logs/log_capture.dart';
import '../screen/screen_capture.dart';
import '../state/state_registry.dart';
import '../ui/target.dart';
import '../ui/ui_driver.dart';
import 'flow_definition.dart';
import 'flow_registry.dart';

class FlowStepResult {
  FlowStepResult({
    required this.index,
    required this.type,
    required this.args,
    required this.status,
    this.durationMs,
    this.error,
    this.screenshot,
    this.logs = const <int>[],
  });

  final int index;
  final String type;
  final Map<String, dynamic> args;
  String status; // passed | failed | skipped
  int? durationMs;
  Map<String, dynamic>? error;
  String? screenshot;
  List<int> logs;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'index': index,
        'type': type,
        'args': args,
        'status': status,
        if (durationMs != null) 'durationMs': durationMs,
        if (error != null) 'error': error,
        if (screenshot != null) 'screenshot': screenshot,
        if (logs.isNotEmpty) 'logs': logs,
      };
}

class FlowRun {
  FlowRun({
    required this.id,
    required this.definition,
    required this.params,
    required this.steps,
    this.group,
  });

  final String id;
  final FlowDefinition definition;

  /// Params supplied to `flows.run`, used to resolve `{{name}}` placeholders.
  final Map<String, dynamic> params;

  /// The definition's steps with params substituted; this is what is executed
  /// and reported back, so a result shows the real values.
  final List<FlowStep> steps;

  /// Optional caller group (`flows.run { group }`), attached to the run, every
  /// flow event, the timeline tag and the result.
  final String? group;

  final DateTime startedAt = DateTime.now();
  DateTime? finishedAt;
  String status = 'running'; // running | passed | failed | cancelled
  int currentStep = 0;
  bool cancelRequested = false;
  final List<FlowStepResult> results = <FlowStepResult>[];

  /// Label → `{ $ref, $type }` produced during this run. Screenshot bytes live
  /// in the ObjectStore group `flow_<runId>`, never inline in a result.
  final Map<String, Map<String, dynamic>> screenshots = <String, Map<String, dynamic>>{};

  Map<String, dynamic> toJson({bool includeScreenshots = false}) => <String, dynamic>{
        'runId': id,
        'name': definition.name,
        if (group != null) 'group': group,
        'status': status,
        'startedAt': startedAt.toUtc().toIso8601String(),
        if (finishedAt != null) 'finishedAt': finishedAt!.toUtc().toIso8601String(),
        'currentStep': currentStep,
        'total': steps.length,
        'steps': [for (final s in results) s.toJson()],
        if (includeScreenshots && screenshots.isNotEmpty) 'screenshots': screenshots,
      };
}

/// Executes flows step by step inside the app, tagging each step in the VM
/// timeline so CPU samples can be filtered per flow step.
class FlowEngine {
  FlowEngine({
    required this.registry,
    required this.ui,
    required this.events,
    required this.logs,
    required this.screen,
    required this.objects,
    this.state,
    this.actions,
    required this.allowStateWrite,
    this.maxScreenshots = 10,
    this.onEvent,
  });

  final FlowRegistry registry;
  final UiDriver ui;
  final EventBus events;
  final LogCapture logs;
  final ScreenCapture screen;
  final ObjectStore objects;
  final StateRegistry? state;
  final ActionRegistry? actions;
  final bool Function() allowStateWrite;

  /// Upper bound on screenshots stored per run, so a long flow cannot exhaust
  /// the object store. Further captures are skipped and logged as a warning.
  final int maxScreenshots;

  /// Optional observer for flow push events, called in addition to the event
  /// bus. Apps use it to mirror progress; tests use it to assert the events.
  final void Function(String type, Map<String, dynamic> payload)? onEvent;

  final Map<String, FlowRun> _runs = <String, FlowRun>{};
  int _ids = 0;

  static const int maxKeptRuns = 50;

  FlowRun? run(String id) => _runs[id];

  Map<String, dynamic> start(String name, Map<String, dynamic>? params, {String? group}) {
    final definition = registry[name];
    if (definition == null) {
      throw BridgeException(
        BridgeErrorCode.notFound,
        "no flow '$name'",
        <String, dynamic>{'registered': registry.flows.map((f) => f.name).toList()},
      );
    }
    if (_runs.values.where((r) => r.status == 'running').length >= 5) {
      throw BridgeException(BridgeErrorCode.conflict, 'too many flows running (max 5); wait or cancel one');
    }
    final resolvedParams = params ?? <String, dynamic>{};
    // Placeholders are resolved before the run exists so a typo fails fast
    // with BAD_REQUEST instead of halfway through the flow.
    final steps = _resolveSteps(definition, resolvedParams);
    final id = 'flow_${++_ids}';
    final run = FlowRun(
      id: id,
      definition: definition,
      params: resolvedParams,
      steps: steps,
      group: group == null || group.isEmpty ? null : group,
    );
    _runs[id] = run;
    final finished = _runs.entries.where((e) => e.value.status != 'running').map((e) => e.key).toList();
    while (_runs.length > maxKeptRuns && finished.isNotEmpty) {
      final evicted = finished.removeAt(0);
      _runs.remove(evicted);
      // Screenshot bytes are only reachable through the run: release them.
      objects.disposeGroup(evicted);
    }
    // The caller of flows.run is implicitly subscribed to this run's events.
    events.setWatching('flow', true);
    unawaited(_execute(run));
    return <String, dynamic>{'runId': id, 'status': 'running'};
  }

  bool cancel(String runId) {
    final run = _runs[runId];
    if (run == null || run.status != 'running') return false;
    run.cancelRequested = true;
    return true;
  }

  Future<void> _execute(FlowRun run) async {
    for (var i = 0; i < run.steps.length; i++) {
      if (run.cancelRequested) {
        run.status = 'cancelled';
        break;
      }
      run.currentStep = i;
      final step = run.steps[i];
      final stopwatch = Stopwatch()..start();
      final logStart = logs.nextSeq;
      developer.Timeline.startSync(timelineTagFor(run, i));
      try {
        final screenshot = await _runStep(run, step);
        stopwatch.stop();
        run.results.add(FlowStepResult(
          index: i,
          type: step.type,
          args: step.args,
          status: 'passed',
          durationMs: stopwatch.elapsedMilliseconds,
          screenshot: screenshot,
          logs: logs.seqsSince(logStart),
        ));
      } catch (error) {
        stopwatch.stop();
        final be = error is BridgeException ? error : BridgeException(BridgeErrorCode.internal, error.toString());
        // A failed step leaves a screenshot behind when capture is possible.
        // A capture failure is logged and never masks the step's own error.
        final shotLabel = await _captureFailureScreenshot(run, i);
        run.results.add(FlowStepResult(
          index: i,
          type: step.type,
          args: step.args,
          status: 'failed',
          durationMs: stopwatch.elapsedMilliseconds,
          error: <String, dynamic>{'code': be.code, 'message': be.message, if (be.details != null) 'details': be.details},
          screenshot: shotLabel,
          logs: logs.seqsSince(logStart),
        ));
        run.status = 'failed';
        _emitFlowEvent(run, <String, dynamic>{'runId': run.id, 'status': 'failed', 'step': i});
        break;
      } finally {
        developer.Timeline.finishSync();
      }
      _emitFlowEvent(
        run,
        <String, dynamic>{'runId': run.id, 'status': 'running', 'step': i, 'stepStatus': run.results.last.status},
      );
    }
    if (run.status == 'running') run.status = 'passed';
    run.finishedAt = DateTime.now();
    events.setWatching('flow', false);
    _emitFlowEvent(run, <String, dynamic>{'runId': run.id, 'status': run.status});
  }

  /// VM timeline tag for a step: `perf_cpu_profile` filters samples by flow
  /// (and group) with it.
  @visibleForTesting
  String timelineTagFor(FlowRun run, int index) {
    final group = run.group;
    final label = group == null ? '' : ' group=$group';
    return 'flutter-bridge flow=${run.definition.name}$label step=$index ${run.steps[index].type}';
  }

  void _emitFlowEvent(FlowRun run, Map<String, dynamic> payload) {
    final event = <String, dynamic>{...payload, if (run.group != null) 'group': run.group};
    onEvent?.call('flow', event);
    events.emit('flow', event, force: true);
  }

  // ---------------------------------------------------------------------------
  // Params
  // ---------------------------------------------------------------------------

  static final RegExp _paramPattern = RegExp(r'\{\{\s*([\w.-]+)\s*\}\}');

  /// Resolves `{{param}}` placeholders in every step argument. Unknown params
  /// collect into one BAD_REQUEST naming the flow and the missing params.
  List<FlowStep> _resolveSteps(FlowDefinition definition, Map<String, dynamic> params) {
    final missing = <String>{};
    final steps = <FlowStep>[];
    for (final step in definition.steps) {
      final resolved = _substitute(step.args, params, missing);
      steps.add(FlowStep(step.type, resolved is Map<String, dynamic> ? resolved : <String, dynamic>{}));
    }
    if (missing.isNotEmpty) {
      final names = missing.toList()..sort();
      throw BridgeException(
        BridgeErrorCode.badRequest,
        "flow '${definition.name}' is missing required param(s): ${names.join(', ')}",
        <String, dynamic>{'flow': definition.name, 'missing': names},
      );
    }
    return steps;
  }

  Object? _substitute(Object? value, Map<String, dynamic> params, Set<String> missing) {
    if (value is String) return _substituteString(value, params, missing);
    if (value is Map) {
      return <String, dynamic>{
        for (final entry in value.entries)
          _substituteString(entry.key.toString(), params, missing).toString(): _substitute(entry.value, params, missing),
      };
    }
    if (value is List) return <Object?>[for (final item in value) _substitute(item, params, missing)];
    return value;
  }

  Object? _substituteString(String input, Map<String, dynamic> params, Set<String> missing) {
    final matches = _paramPattern.allMatches(input).toList();
    if (matches.isEmpty) return input;
    // A lone placeholder keeps the param's type so numbers, lists and maps
    // can be substituted into `expect_state` / `set_state` values.
    if (matches.length == 1 && matches.single.start == 0 && matches.single.end == input.length) {
      final name = matches.single.group(1)!;
      if (!params.containsKey(name)) {
        missing.add(name);
        return input;
      }
      return params[name];
    }
    final buffer = StringBuffer();
    var cursor = 0;
    for (final match in matches) {
      buffer.write(input.substring(cursor, match.start));
      final name = match.group(1)!;
      if (params.containsKey(name)) {
        buffer.write(_stringifyParam(params[name]));
      } else {
        missing.add(name);
        buffer.write(match.group(0));
      }
      cursor = match.end;
    }
    buffer.write(input.substring(cursor));
    return buffer.toString();
  }

  String _stringifyParam(Object? value) {
    if (value == null) return '';
    if (value is String) return value;
    if (value is num || value is bool) return value.toString();
    return jsonEncode(value);
  }

  // ---------------------------------------------------------------------------
  // Screenshots
  // ---------------------------------------------------------------------------

  /// Captures the screen and stores it under the run's object group. Throws
  /// when the capture fails so an explicit `screenshot` step fails with it;
  /// returns null (and logs a warning) when the per-run cap is reached.
  Future<String?> _storeScreenshot(
    FlowRun run,
    String label,
    String reason, {
    double? maxPixelRatio,
  }) async {
    final existing = run.screenshots[label];
    if (existing == null && run.screenshots.length >= maxScreenshots) {
      logs.add(
        BridgeLogLevel.warn,
        'flow',
        "screenshot cap reached ($maxScreenshots) for ${run.id}; skipped '$label' ($reason)",
      );
      return null;
    }
    final shot = await screen.capture(maxPixelRatio: maxPixelRatio);
    final encoded = shot['base64'];
    if (encoded is! String || encoded.isEmpty) {
      throw BridgeException(BridgeErrorCode.internal, 'screen capture returned no image data');
    }
    // Reusing a label replaces the previous image; release it so the run's
    // object group does not keep an unreachable copy.
    final previous = existing?['\$ref'];
    if (previous is String) objects.dispose(<String>[previous], group: run.id);
    run.screenshots[label] = objects.store(base64Decode(encoded), group: run.id);
    return label;
  }

  /// Best-effort screenshot of a failed step: a capture failure is logged and
  /// the step keeps its original error.
  Future<String?> _captureFailureScreenshot(FlowRun run, int index) async {
    final label = _uniqueLabel(run, 'failed_$index');
    try {
      return await _storeScreenshot(run, label, 'step $index failed');
    } catch (error) {
      logs.add(BridgeLogLevel.warn, 'flow', "could not capture screenshot '$label' (step $index failed): $error");
      return null;
    }
  }

  String _uniqueLabel(FlowRun run, String base) {
    if (!run.screenshots.containsKey(base)) return base;
    var suffix = 2;
    while (run.screenshots.containsKey('${base}_$suffix')) {
      suffix++;
    }
    return '${base}_$suffix';
  }

  Future<String?> _runStep(FlowRun run, FlowStep step) async {
    final a = step.args;
    switch (step.type) {
      case 'tap':
        await ui.tapTarget(_target(a));
        return null;
      case 'long_press':
        await ui.longPressTarget(
          _target(a),
          null,
          Duration(milliseconds: (a['durationMs'] as num?)?.toInt() ?? 600),
        );
        return null;
      case 'drag':
        final dragTarget = _target(a);
        await ui.dragTarget(
          dragTarget,
          await ui.resolveOneAsync(dragTarget),
          Offset((a['dx'] as num?)?.toDouble() ?? 0, (a['dy'] as num?)?.toDouble() ?? 0),
        );
        return null;
      case 'scroll':
        await ui.scrollTarget(
          target: a['target'] == null ? null : UiTarget.fromJson(a['target']),
          delta: Offset((a['dx'] as num?)?.toDouble() ?? 0, (a['dy'] as num?)?.toDouble() ?? -300),
          untilVisible: a['untilVisible'] == null ? null : UiTarget.fromJson(a['untilVisible']),
        );
        return null;
      case 'enter_text':
        // Accept both { target: {...} } and flat selectors. `text` here is the
        // content to type, so it must not be used as a text selector.
        await ui.enterTextTarget(
          target: _optionalTarget(a),
          text: (a['text'] ?? '').toString(),
          submit: a['submit'] == true,
        );
        return null;
      case 'press_key':
        await ui.pressKeyTarget((a['key'] ?? 'enter').toString());
        return null;
      case 'navigate':
        await ui.navigate(
          (a['op'] ?? 'push').toString(),
          a['location'] as String?,
          a['arguments'] as Map<String, dynamic>?,
        );
        return null;
      case 'wait_until':
        await _waitUntil(a);
        return null;
      case 'expect':
        await _expect(a);
        return null;
      case 'expect_state':
        await _expectState(a);
        return null;
      case 'run_action':
        await _runAction(a);
        return null;
      case 'set_state':
        await _setState(a);
        return null;
      case 'snapshot':
        _requireState('snapshot').snapshot((a['label'] ?? 'snap_${DateTime.now().millisecondsSinceEpoch}').toString());
        return null;
      case 'screenshot':
        final label = (a['label'] ?? 'shot_${run.screenshots.length + 1}').toString();
        return _storeScreenshot(
          run,
          label,
          'screenshot step',
          maxPixelRatio: (a['maxPixelRatio'] as num?)?.toDouble(),
        );
      case 'log':
        logs.add(
          BridgeLogLevel.values.firstWhere(
            (l) => l.name == (a['level'] ?? 'info').toString(),
            orElse: () => BridgeLogLevel.info,
          ),
          'flow',
          (a['message'] ?? '').toString(),
        );
        return null;
      case 'delay':
        await Future<void>.delayed(_parseDuration(a['ms'] ?? a['duration'] ?? 500));
        return null;
      default:
        throw BridgeException(BridgeErrorCode.badRequest, "unsupported flow step '${step.type}'");
    }
  }

  UiTarget _target(Map<String, dynamic> a) {
    if (a['by'] != null) return UiTarget.fromJson(a);
    // `widget` is the documented alias for a widget-type selector and wins
    // over `text` in `expect: { widget: CartBadge, text: "1" }`, where `text`
    // is the assertion and not the selector.
    for (final selector in const ['widget', 'text', 'key', 'semantics', 'type', 'inspectorId', 'offset']) {
      if (a[selector] != null) {
        return UiTarget(
          by: selector == 'widget' ? 'type' : selector,
          value: a[selector].toString(),
          index: (a['index'] as num?)?.toInt(),
          exact: a['exact'] as bool? ?? true,
        );
      }
    }
    throw BridgeException(BridgeErrorCode.badRequest, 'step needs a target selector (text, key, semantics, type…)', <String, dynamic>{'args': a});
  }

  /// Target resolver for steps where `text` is content, not a selector.
  UiTarget? _optionalTarget(Map<String, dynamic> a) {
    if (a['target'] != null) return UiTarget.fromJson(a['target']);
    for (final selector in const ['key', 'semantics', 'type', 'inspectorId', 'offset']) {
      if (a[selector] != null) {
        return UiTarget(
          by: selector,
          value: a[selector].toString(),
          index: (a['index'] as num?)?.toInt(),
          exact: a['exact'] as bool? ?? true,
        );
      }
    }
    return null;
  }

  StateRegistry _requireState(String what) {
    final registry = state;
    if (registry == null) {
      throw BridgeException(BridgeErrorCode.unsupported, "step '$what' requires a StateRegistry in FlutterBridge.init");
    }
    return registry;
  }

  Future<void> _waitUntil(Map<String, dynamic> a) async {
    // Documented form: `wait_until: { finder: { text: ... }, timeout: 5s }`.
    // The flat form (`text:` next to `timeout:`) keeps working.
    final finder = a['finder'];
    final selector = finder is Map<String, dynamic> ? finder : a;
    final timeoutValue = a['timeout'] ?? (finder is Map<String, dynamic> ? finder['timeout'] : null) ?? 5000;
    final timeout = _parseDuration(timeoutValue);
    final target = _target(selector);
    await ui.prepare(target);
    final deadline = DateTime.now().add(timeout);
    while (DateTime.now().isBefore(deadline)) {
      final matches = ui.resolve(target, allowEmpty: true);
      if (matches.isNotEmpty) return;
      await Future<void>.delayed(const Duration(milliseconds: 100));
    }
    throw BridgeException(BridgeErrorCode.timeout, 'wait_until ${target.describe()} timed out after ${timeout.inMilliseconds}ms');
  }

  /// Asserts something about a widget: with `widget:` the type is searched and
  /// `text:` is then asserted inside that widget (docs/ARCHITECTURE.md §6.3),
  /// e.g. `expect: { widget: CartBadge, text: "1" }`.
  Future<void> _expect(Map<String, dynamic> a) async {
    final target = _target(a);
    final resolved = await ui.resolveOneAsync(target);
    final expectedText = a['text'];
    if (expectedText == null) return;
    final texts = ui.textsUnder(resolved);
    final expected = expectedText.toString();
    final exact = a['exact'] as bool? ?? true;
    final found = texts.any((t) => exact ? t == expected : t.contains(expected));
    if (!found) {
      throw BridgeException(
        BridgeErrorCode.expectationFailed,
        'expected text "$expected" under ${target.describe()}, found ${texts.take(10).toList()}',
      );
    }
  }

  Future<void> _expectState(Map<String, dynamic> a) async {
    final registry = _requireState('expect_state');
    final path = a['path'];
    if (path is! String) throw BridgeException(BridgeErrorCode.badRequest, "expect_state needs a 'path'");
    final actual = registry.encodeValue(registry.read(path));
    if (a.containsKey('equals')) {
      final expected = a['equals'];
      if (!_deepEquals(expected, actual)) {
        throw BridgeException(
          BridgeErrorCode.expectationFailed,
          'state[$path] expected ${jsonEncode(expected)} but was ${jsonEncode(actual)}',
          <String, dynamic>{'path': path, 'expected': expected, 'actual': actual},
        );
      }
    }
    if (a['matches'] != null) {
      final pattern = RegExp(a['matches'].toString());
      if (!pattern.hasMatch(jsonEncode(actual))) {
        throw BridgeException(
          BridgeErrorCode.expectationFailed,
          'state[$path] ${jsonEncode(actual)} does not match ${a['matches']}',
        );
      }
    }
  }

  /// Structural equality where numbers compare numerically (0 == 0.0), lists
  /// element-wise and maps by key. JSON encoding would reject 0 vs 0.0.
  bool _deepEquals(Object? expected, Object? actual) {
    if (expected is num && actual is num) return expected == actual;
    if (expected is List && actual is List) {
      if (expected.length != actual.length) return false;
      for (var i = 0; i < expected.length; i++) {
        if (!_deepEquals(expected[i], actual[i])) return false;
      }
      return true;
    }
    if (expected is Map && actual is Map) {
      if (expected.length != actual.length) return false;
      for (final key in expected.keys) {
        if (!actual.containsKey(key)) return false;
        if (!_deepEquals(expected[key], actual[key])) return false;
      }
      return true;
    }
    return expected == actual;
  }

  Future<void> _runAction(Map<String, dynamic> a) async {
    final registry = actions;
    if (registry == null) {
      throw BridgeException(BridgeErrorCode.unsupported, "step 'run_action' requires an ActionRegistry in FlutterBridge.init");
    }
    final name = a['name'];
    if (name is! String) throw BridgeException(BridgeErrorCode.badRequest, "run_action needs a 'name'");
    try {
      await registry.run(name, (a['args'] as Map<String, dynamic>?) ?? <String, dynamic>{});
    } catch (error) {
      throw BridgeException(BridgeErrorCode.internal, "action '$name' threw: $error");
    }
  }

  Future<void> _setState(Map<String, dynamic> a) async {
    final registry = _requireState('set_state');
    final path = a['path'];
    if (path is! String) throw BridgeException(BridgeErrorCode.badRequest, "set_state needs a 'path'");
    registry.write(path, a['value'], allowed: allowStateWrite());
  }

  Duration _parseDuration(Object? value) {
    if (value is num) return Duration(milliseconds: value.toInt());
    if (value is String) {
      final match = RegExp(r'^(\d+(?:\.\d+)?)\s*(ms|s|m)?$').firstMatch(value.trim());
      if (match != null) {
        final amount = double.parse(match.group(1)!);
        return switch (match.group(2) ?? 'ms') {
          's' => Duration(milliseconds: (amount * 1000).round()),
          'm' => Duration(minutes: amount.round()),
          _ => Duration(milliseconds: amount.round()),
        };
      }
    }
    throw BridgeException(BridgeErrorCode.badRequest, "invalid duration '$value' (use ms number or '5s')");
  }

  void registerOps(ExtensionRegistrar registrar) {
    registrar.register('flows.list', (args) async {
      return <String, dynamic>{
        'flows': [for (final f in registry.flows) f.toJson()],
      };
    });
    registrar.register('flows.run', (args) async {
      final name = args['name'];
      if (name is! String) throw BridgeException(BridgeErrorCode.badRequest, "flows.run needs a 'name'");
      final params = args['params'];
      if (params != null && params is! Map<String, dynamic>) {
        throw BridgeException(BridgeErrorCode.badRequest, "flows.run 'params' must be an object");
      }
      final group = args['group'];
      return start(
        name,
        params as Map<String, dynamic>?,
        group: group == null ? null : group.toString(),
      );
    });
    registrar.register('flows.status', (args) async {
      final run = _requireRun(args);
      return <String, dynamic>{
        'runId': run.id,
        if (run.group != null) 'group': run.group,
        'status': run.status,
        'currentStep': run.currentStep,
        'total': run.steps.length,
      };
    });
    registrar.register('flows.cancel', (args) async {
      final runId = args['runId'];
      if (runId is! String) throw BridgeException(BridgeErrorCode.badRequest, "flows.cancel needs a 'runId'");
      return <String, dynamic>{'cancelled': cancel(runId)};
    });
    registrar.register('flows.result', (args) async {
      final run = _requireRun(args);
      return run.toJson(includeScreenshots: args['includeScreenshots'] == true);
    });
  }

  FlowRun _requireRun(Map<String, dynamic> args) {
    final runId = args['runId'];
    if (runId is! String) throw BridgeException(BridgeErrorCode.badRequest, "missing 'runId'");
    final run = _runs[runId];
    if (run == null) throw BridgeException(BridgeErrorCode.notFound, "no flow run '$runId'");
    return run;
  }
}
