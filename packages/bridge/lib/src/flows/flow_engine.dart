import 'dart:async';
import 'dart:convert';
import 'dart:developer' as developer;

import 'package:flutter/widgets.dart';

import '../actions/action_registry.dart';
import '../core/envelope.dart';
import '../core/event_bus.dart';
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
  FlowRun({required this.id, required this.definition, required this.params});

  final String id;
  final FlowDefinition definition;
  final Map<String, dynamic> params;
  final DateTime startedAt = DateTime.now();
  DateTime? finishedAt;
  String status = 'running'; // running | passed | failed | cancelled
  int currentStep = 0;
  bool cancelRequested = false;
  final List<FlowStepResult> steps = <FlowStepResult>[];
  final Map<String, String> screenshots = <String, String>{};

  Map<String, dynamic> toJson({bool includeScreenshots = false}) => <String, dynamic>{
        'runId': id,
        'name': definition.name,
        'status': status,
        'startedAt': startedAt.toUtc().toIso8601String(),
        if (finishedAt != null) 'finishedAt': finishedAt!.toUtc().toIso8601String(),
        'currentStep': currentStep,
        'total': definition.steps.length,
        'steps': [for (final s in steps) s.toJson()],
        if (includeScreenshots) 'screenshots': screenshots,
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
    this.state,
    this.actions,
    required this.allowStateWrite,
  });

  final FlowRegistry registry;
  final UiDriver ui;
  final EventBus events;
  final LogCapture logs;
  final ScreenCapture screen;
  final StateRegistry? state;
  final ActionRegistry? actions;
  final bool Function() allowStateWrite;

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
    final id = 'flow_${++_ids}';
    final run = FlowRun(id: id, definition: definition, params: params ?? <String, dynamic>{});
    _runs[id] = run;
    final finished = _runs.entries.where((e) => e.value.status != 'running').map((e) => e.key).toList();
    while (_runs.length > maxKeptRuns && finished.isNotEmpty) {
      _runs.remove(finished.removeAt(0));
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
    final steps = run.definition.steps;
    for (var i = 0; i < steps.length; i++) {
      if (run.cancelRequested) {
        run.status = 'cancelled';
        break;
      }
      run.currentStep = i;
      final step = steps[i];
      final stopwatch = Stopwatch()..start();
      final logStart = logs.nextSeq;
      developer.Timeline.startSync(
        'flutter-bridge flow=${run.definition.name} step=$i ${step.type}',
      );
      try {
        final screenshot = await _runStep(run, step);
        stopwatch.stop();
        run.steps.add(FlowStepResult(
          index: i,
          type: step.type,
          args: step.args,
          status: 'passed',
          durationMs: stopwatch.elapsedMilliseconds,
          screenshot: screenshot,
          logs: _logRange(logStart),
        ));
      } catch (error) {
        stopwatch.stop();
        final be = error is BridgeException ? error : BridgeException(BridgeErrorCode.internal, error.toString());
        run.steps.add(FlowStepResult(
          index: i,
          type: step.type,
          args: step.args,
          status: 'failed',
          durationMs: stopwatch.elapsedMilliseconds,
          error: <String, dynamic>{'code': be.code, 'message': be.message, if (be.details != null) 'details': be.details},
          logs: _logRange(logStart),
        ));
        run.status = 'failed';
        events.emit('flow', <String, dynamic>{'runId': run.id, 'status': 'failed', 'step': i}, force: true);
        break;
      } finally {
        developer.Timeline.finishSync();
      }
      events.emit(
        'flow',
        <String, dynamic>{'runId': run.id, 'status': 'running', 'step': i, 'stepStatus': run.steps.last.status},
        force: true,
      );
    }
    if (run.status == 'running') run.status = 'passed';
    run.finishedAt = DateTime.now();
    events.setWatching('flow', false);
    events.emit('flow', <String, dynamic>{'runId': run.id, 'status': run.status}, force: true);
  }

  List<int> _logRange(int startSeqExclusive) {
    final end = logs.nextSeq;
    if (end <= startSeqExclusive) return const <int>[];
    // Seq range of log entries produced during the step: [start+1, end].
    return <int>[startSeqExclusive + 1, end];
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
        await ui.enterTextTarget(
          target: a['target'] == null ? null : UiTarget.fromJson(a['target']),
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
        final shot = await screen.capture(maxPixelRatio: (a['maxPixelRatio'] as num?)?.toDouble());
        final label = (a['label'] ?? 'shot_${run.screenshots.length + 1}').toString();
        run.screenshots[label] = shot['base64'] as String;
        return label;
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
    for (final selector in const ['text', 'key', 'semantics', 'type', 'inspectorId', 'offset']) {
      if (a[selector] != null) {
        return UiTarget(
          by: selector,
          value: a[selector].toString(),
          index: (a['index'] as num?)?.toInt(),
          exact: a['exact'] as bool? ?? true,
        );
      }
    }
    throw BridgeException(BridgeErrorCode.badRequest, 'step needs a target selector (text, key, semantics, type…)', <String, dynamic>{'args': a});
  }

  StateRegistry _requireState(String what) {
    final registry = state;
    if (registry == null) {
      throw BridgeException(BridgeErrorCode.unsupported, "step '$what' requires a StateRegistry in FlutterBridge.init");
    }
    return registry;
  }

  Future<void> _waitUntil(Map<String, dynamic> a) async {
    final timeout = _parseDuration(a['timeout'] ?? 5000);
    final target = _target(a);
    await ui.prepare(target);
    final deadline = DateTime.now().add(timeout);
    while (DateTime.now().isBefore(deadline)) {
      final matches = ui.resolve(target, allowEmpty: true);
      if (matches.isNotEmpty) return;
      await Future<void>.delayed(const Duration(milliseconds: 100));
    }
    throw BridgeException(BridgeErrorCode.timeout, 'wait_until ${target.describe()} timed out after ${timeout.inMilliseconds}ms');
  }

  Future<void> _expect(Map<String, dynamic> a) async {
    final target = _target(a);
    final resolved = await ui.resolveOneAsync(target);
    final expectedText = a['text'];
    if (expectedText != null) {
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
      return start(name, args['params'] as Map<String, dynamic>?, group: args['group'] as String?);
    });
    registrar.register('flows.status', (args) async {
      final run = _requireRun(args);
      return <String, dynamic>{
        'runId': run.id,
        'status': run.status,
        'currentStep': run.currentStep,
        'total': run.definition.steps.length,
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
