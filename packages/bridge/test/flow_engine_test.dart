import 'package:flutter_dev_bridge/flutter_dev_bridge.dart';
import 'package:flutter_dev_bridge/src/core/envelope.dart';
import 'package:flutter_dev_bridge/src/core/event_bus.dart';
import 'package:flutter_dev_bridge/src/core/object_store.dart';
import 'package:flutter_dev_bridge/src/flows/flow_engine.dart';
import 'package:flutter_dev_bridge/src/logs/log_capture.dart';
import 'package:flutter_dev_bridge/src/screen/screen_capture.dart';
import 'package:flutter_dev_bridge/src/ui/ui_driver.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  late ObjectStore objects;
  late EventBus events;
  late StateRegistry state;
  late ActionRegistry actions;
  late LogCapture logs;
  late FlowRegistry registry;
  late FlowEngine engine;
  int count = 0;

  setUp(() {
    objects = ObjectStore();
    events = EventBus();
    state = StateRegistry()..attach(objects: objects, events: events);
    count = 0;
    state.register('count', read: () => count, write: (v) => count = v as int);
    actions = ActionRegistry()..register('bump', (args) => count++);
    logs = LogCapture(events: events, objects: objects);
    registry = FlowRegistry();
    engine = FlowEngine(
      registry: registry,
      ui: UiDriver(),
      events: events,
      logs: logs,
      screen: ScreenCapture(),
      state: state,
      actions: actions,
      allowStateWrite: () => true,
    );
  });

  Future<FlowRun> runToCompletion(String name) async {
    final started = engine.start(name, null);
    final runId = started['runId'] as String;
    final deadline = DateTime.now().add(const Duration(seconds: 5));
    while (engine.run(runId)!.status == 'running') {
      expect(DateTime.now().isBefore(deadline), isTrue, reason: 'flow did not finish');
      await Future<void>.delayed(const Duration(milliseconds: 5));
    }
    return engine.run(runId)!;
  }

  test('runs state, action, log and delay steps', () async {
    registry.registerYaml('''
name: happy
steps:
  - expect_state: { path: count, equals: 0 }
  - set_state: { path: count, value: 5 }
  - run_action: { name: bump }
  - snapshot: { label: s1 }
  - log: { message: halfway }
  - delay: { ms: 5 }
''');
    final run = await runToCompletion('happy');
    expect(run.status, 'passed');
    expect(run.steps.length, 6);
    expect(run.steps.every((s) => s.status == 'passed'), isTrue);
    expect(count, 6);
    expect(logs.query().any((e) => e.message == 'halfway'), isTrue);
    expect(run.steps.first.durationMs, isNotNull);
  });

  test('fails on a broken expectation and stops', () async {
    registry.registerYaml('''
name: failing
steps:
  - expect_state: { path: count, equals: 3 }
  - set_state: { path: count, value: 99 }
''');
    final run = await runToCompletion('failing');
    expect(run.status, 'failed');
    expect(run.steps.length, 1);
    expect(run.steps.single.status, 'failed');
    expect(run.steps.single.error!['code'], 'EXPECTATION_FAILED');
    expect(count, 0);
  });

  test('set_state is refused when writes are not allowed', () async {
    final strict = FlowEngine(
      registry: registry,
      ui: UiDriver(),
      events: events,
      logs: logs,
      screen: ScreenCapture(),
      state: state,
      actions: actions,
      allowStateWrite: () => false,
    );
    registry.registerYaml('name: strict\nsteps:\n  - set_state: { path: count, value: 1 }\n');
    final started = strict.start('strict', null);
    final runId = started['runId'] as String;
    while (strict.run(runId)!.status == 'running') {
      await Future<void>.delayed(const Duration(milliseconds: 5));
    }
    expect(strict.run(runId)!.status, 'failed');
    expect(count, 0);
  });

  test('unknown flows fail with the registered list', () {
    try {
      engine.start('nope', null);
      fail('should throw');
    } on BridgeException catch (e) {
      expect(e.code, 'NOT_FOUND');
    }
  });

  test('cancels a running flow between steps', () async {
    registry.registerYaml('''
name: slow
steps:
  - delay: { ms: 300 }
  - set_state: { path: count, value: 1 }
''');
    final started = engine.start('slow', null);
    final runId = started['runId'] as String;
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(engine.cancel(runId), isTrue);
    while (engine.run(runId)!.status == 'running') {
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
    expect(engine.run(runId)!.status, 'cancelled');
    expect(count, 0);
  });
}
