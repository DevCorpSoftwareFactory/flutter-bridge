import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_dev_bridge/flutter_dev_bridge.dart';
import 'package:flutter_dev_bridge/src/core/envelope.dart';
import 'package:flutter_dev_bridge/src/core/event_bus.dart';
import 'package:flutter_dev_bridge/src/core/object_store.dart';
import 'package:flutter_dev_bridge/src/flows/flow_engine.dart';
import 'package:flutter_dev_bridge/src/logs/log_capture.dart';
import 'package:flutter_dev_bridge/src/screen/screen_capture.dart';
import 'package:flutter_dev_bridge/src/ui/ui_driver.dart';
import 'package:flutter_test/flutter_test.dart';

/// A 1×1 PNG, enough for the engine to store real bytes without a render tree.
const String _tinyPng =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/// Stands in for [ScreenCapture], which needs a live debug layer.
class _FakeScreen extends ScreenCapture {
  _FakeScreen({this.fail = false});

  bool fail;
  int captures = 0;

  @override
  Future<Map<String, dynamic>> capture({
    String? target,
    int margin = 0,
    double? maxPixelRatio,
    Rect? region,
  }) async {
    captures++;
    if (fail) throw BridgeException(BridgeErrorCode.unsupported, 'the root layer is not accessible');
    return <String, dynamic>{
      'bytes': 68,
      'base64': _tinyPng,
      'width': 1,
      'height': 1,
      'pixelRatio': maxPixelRatio ?? 1.0,
    };
  }
}

class CartBadge extends StatelessWidget {
  const CartBadge({super.key});

  @override
  Widget build(BuildContext context) => const Center(child: Text('1'));
}

void main() {
  late ObjectStore objects;
  late EventBus events;
  late StateRegistry state;
  late ActionRegistry actions;
  late LogCapture logs;
  late FlowRegistry registry;
  late _FakeScreen screen;
  late FlowEngine engine;
  int count = 0;

  FlowEngine buildEngine({int maxScreenshots = 10, void Function(String, Map<String, dynamic>)? onEvent}) {
    return FlowEngine(
      registry: registry,
      ui: UiDriver(),
      events: events,
      logs: logs,
      screen: screen,
      objects: objects,
      state: state,
      actions: actions,
      allowStateWrite: () => true,
      maxScreenshots: maxScreenshots,
      onEvent: onEvent,
    );
  }

  setUp(() {
    objects = ObjectStore();
    events = EventBus();
    state = StateRegistry()..attach(objects: objects, events: events);
    count = 0;
    state.register('count', read: () => count, write: (v) => count = v as int);
    actions = ActionRegistry()..register('bump', (args) => count++);
    logs = LogCapture(events: events, objects: objects);
    registry = FlowRegistry();
    screen = _FakeScreen();
    engine = buildEngine();
  });

  Future<FlowRun> waitFor(FlowEngine target, String runId) async {
    final deadline = DateTime.now().add(const Duration(seconds: 5));
    while (target.run(runId)!.status == 'running') {
      expect(DateTime.now().isBefore(deadline), isTrue, reason: 'flow did not finish');
      await Future<void>.delayed(const Duration(milliseconds: 5));
    }
    return target.run(runId)!;
  }

  Future<FlowRun> runFlow(
    String name, {
    Map<String, dynamic>? params,
    String? group,
    FlowEngine? withEngine,
  }) async {
    final target = withEngine ?? engine;
    final started = target.start(name, params, group: group);
    return waitFor(target, started['runId'] as String);
  }

  /// Runs a flow inside a widget test: the engine starts asynchronously, so
  /// pump until it reaches a terminal status.
  Future<FlowRun> pumpFlow(WidgetTester tester, String name) async {
    final started = engine.start(name, null);
    final runId = started['runId'] as String;
    for (var i = 0; i < 100 && engine.run(runId)!.status == 'running'; i++) {
      await tester.pump(const Duration(milliseconds: 10));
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
    final run = await runFlow('happy');
    expect(run.status, 'passed');
    expect(run.results.length, 6);
    expect(run.results.every((s) => s.status == 'passed'), isTrue);
    expect(count, 6);
    expect(logs.query().any((e) => e.message == 'halfway'), isTrue);
    expect(run.results.first.durationMs, isNotNull);
  });

  test('fails on a broken expectation and stops', () async {
    registry.registerYaml('''
name: failing
steps:
  - expect_state: { path: count, equals: 3 }
  - set_state: { path: count, value: 99 }
''');
    final run = await runFlow('failing');
    expect(run.status, 'failed');
    expect(run.results.length, 1);
    expect(run.results.single.status, 'failed');
    expect(run.results.single.error!['code'], 'EXPECTATION_FAILED');
    expect(count, 0);
  });

  test('set_state is refused when writes are not allowed', () async {
    final strict = FlowEngine(
      registry: registry,
      ui: UiDriver(),
      events: events,
      logs: logs,
      screen: screen,
      objects: objects,
      state: state,
      actions: actions,
      allowStateWrite: () => false,
    );
    registry.registerYaml('name: strict\nsteps:\n  - set_state: { path: count, value: 1 }\n');
    final run = await runFlow('strict', withEngine: strict);
    expect(run.status, 'failed');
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
    await waitFor(engine, runId);
    expect(engine.run(runId)!.status, 'cancelled');
    expect(count, 0);
  });

  group('params', () {
    test('substitutes nested args and keeps the param type', () async {
      Map<String, dynamic>? captured;
      actions.register('capture', (args) {
        captured = args;
        return null;
      });
      registry.registerYaml('''
name: param
steps:
  - run_action:
      name: capture
      args:
        text: "{{query}}"
        nested:
          list: ["{{quantity}}", "x-{{query}}"]
          map: { inner: "{{query}}!" }
''');
      final run = await runFlow('param', params: {'query': 'laptop', 'quantity': 3});
      expect(run.status, 'passed');
      final args = captured!;
      expect(args['text'], 'laptop');
      final nested = args['nested'] as Map<String, dynamic>;
      expect(nested['list'], <Object?>[3, 'x-laptop']);
      expect((nested['map'] as Map<String, dynamic>)['inner'], 'laptop!');
    });

    test('substitutes expected values in expect_state with their real type', () async {
      count = 7;
      registry.registerYaml('name: pstate\nsteps:\n  - expect_state: { path: count, equals: "{{expected}}" }\n');
      final run = await runFlow('pstate', params: {'expected': 7});
      expect(run.status, 'passed');
      // A lone placeholder is replaced by the value itself, not its string form.
      expect(run.results.single.args['equals'], 7);
    });

    test('fails fast with BAD_REQUEST listing every missing param and the flow', () {
      registry.registerYaml('''
name: needs
steps:
  - log: { message: "{{alpha}}" }
  - log: { message: "{{beta}} and {{alpha}}" }
  - run_action: { name: bump, args: { nested: ["{{delta}}"] } }
''');
      try {
        engine.start('needs', <String, dynamic>{'gamma': 1});
        fail('should throw');
      } on BridgeException catch (e) {
        expect(e.code, BridgeErrorCode.badRequest);
        expect(e.message, contains("flow 'needs'"));
        expect(e.details!['flow'], 'needs');
        expect(e.details!['missing'], <String>['alpha', 'beta', 'delta']);
      }
    });

    test('reports the substituted args in the result', () async {
      registry.registerYaml('name: seen\nsteps:\n  - log: { message: "hello {{who}}" }\n');
      final run = await runFlow('seen', params: {'who': 'agent'});
      expect(run.results.single.args['message'], 'hello agent');
      expect(run.toJson()['steps'], isA<List<dynamic>>());
    });
  });

  test('attaches the group to the run, every flow event and the timeline tag', () async {
    final seen = <Map<String, dynamic>>[];
    final grouped = buildEngine(onEvent: (type, payload) {
      if (type == 'flow') seen.add(payload);
    });
    registry.registerYaml('name: grouped\nsteps:\n  - log: { message: hi }\n');

    final run = await runFlow('grouped', group: 'e2e', withEngine: grouped);
    expect(run.group, 'e2e');
    expect(run.toJson()['group'], 'e2e');
    expect(seen, isNotEmpty);
    expect(seen.every((event) => event['group'] == 'e2e'), isTrue, reason: 'every flow event carries the group');
    expect(seen.last['status'], 'passed');
    expect(grouped.timelineTagFor(run, 0), contains('group=e2e'));

    final plain = await runFlow('grouped');
    expect(plain.group, isNull);
    expect(plain.toJson().containsKey('group'), isFalse);
    expect(grouped.timelineTagFor(plain, 0), isNot(contains('group=')));
  });

  test('empty group behaves as no group', () async {
    registry.registerYaml('name: blank\nsteps:\n  - delay: { ms: 1 }\n');
    final run = await runFlow('blank', group: '');
    expect(run.group, isNull);
    expect(run.toJson().containsKey('group'), isFalse);
  });

  test('captures a screenshot for a failed step and stores it as a \$ref', () async {
    registry.registerYaml('name: failshot\nsteps:\n  - expect_state: { path: count, equals: 3 }\n');
    final run = await runFlow('failshot');
    expect(run.status, 'failed');
    final step = run.results.single;
    expect(step.error!['code'], 'EXPECTATION_FAILED');
    expect(step.screenshot, 'failed_0');

    final json = run.toJson(includeScreenshots: true);
    final screenshots = json['screenshots'] as Map<String, dynamic>;
    final ref = screenshots['failed_0'] as Map<String, dynamic>;
    expect(ref['\$ref'], startsWith('obj_'));
    expect(ref['\$type'], 'Uint8List');
    expect(objects.get(ref['\$ref'] as String, group: run.id), isA<Uint8List>());
    // The result stays JSON-safe: only refs travel, never the raw bytes.
    expect(() => jsonEncode(json), returnsNormally);
    expect(screen.captures, 1);
  });

  test('keeps the original failure when the failed-step screenshot cannot be captured', () async {
    final blind = FlowEngine(
      registry: registry,
      ui: UiDriver(),
      events: events,
      logs: logs,
      screen: _FakeScreen(fail: true),
      objects: objects,
      state: state,
      actions: actions,
      allowStateWrite: () => true,
    );
    registry.registerYaml('name: blind\nsteps:\n  - expect_state: { path: count, equals: 3 }\n');
    final run = await runFlow('blind', withEngine: blind);
    expect(run.status, 'failed');
    expect(run.results.single.error!['code'], 'EXPECTATION_FAILED');
    expect(run.results.single.screenshot, isNull);
    expect(run.screenshots, isEmpty);
    expect(
      logs.query(level: 'warn').any((e) => e.message.contains("could not capture screenshot 'failed_0'")),
      isTrue,
    );
  });

  test('fails a screenshot step when the capture fails and logs the fallback capture', () async {
    final blind = FlowEngine(
      registry: registry,
      ui: UiDriver(),
      events: events,
      logs: logs,
      screen: _FakeScreen(fail: true),
      objects: objects,
      state: state,
      actions: actions,
      allowStateWrite: () => true,
    );
    registry.registerYaml('name: blind_shot\nsteps:\n  - screenshot: { label: after_search }\n');
    final run = await runFlow('blind_shot', withEngine: blind);
    expect(run.status, 'failed');
    expect(run.results.single.error!['code'], BridgeErrorCode.unsupported);
    expect(run.results.single.screenshot, isNull);
    expect(run.screenshots, isEmpty);
    expect(
      logs.query(level: 'warn').any((e) => e.message.contains("could not capture screenshot 'failed_0'")),
      isTrue,
    );
  });

  test('screenshot steps keep their label and reference stored bytes', () async {
    registry.registerYaml('''
name: shots
steps:
  - screenshot: { label: after_search }
''');
    final run = await runFlow('shots');
    expect(run.status, 'passed');
    expect(run.results.single.screenshot, 'after_search');
    final ref = run.screenshots['after_search']!;
    expect(ref['\$ref'], startsWith('obj_'));
    expect(run.toJson()['screenshots'], isNull, reason: 'screenshots are opt-in in the result');
    expect((run.toJson(includeScreenshots: true)['screenshots'] as Map<String, dynamic>).keys, ['after_search']);
  });

  test('caps screenshots per run and logs when the cap is hit', () async {
    final capped = buildEngine(maxScreenshots: 2);
    registry.registerYaml('''
name: many
steps:
  - screenshot: { label: one }
  - screenshot: { label: two }
  - screenshot: { label: three }
''');
    final run = await runFlow('many', withEngine: capped);
    expect(run.status, 'passed');
    expect(run.screenshots.keys, <String>['one', 'two']);
    expect(run.results[2].screenshot, isNull);
    expect(screen.captures, 2);
    expect(logs.query(level: 'warn').any((e) => e.message.contains('screenshot cap reached (2)')), isTrue);
  });

  test('reports the actual log seq ids produced during each step', () async {
    actions.register('chatty', (args) {
      for (var i = 0; i < 3; i++) {
        logs.add(BridgeLogLevel.info, 'app', 'line $i');
      }
      return null;
    });
    registry.registerYaml('''
name: chatty
steps:
  - run_action: { name: chatty }
  - log: { message: done }
''');
    final run = await runFlow('chatty');
    expect(run.results[0].logs.length, 3);
    expect(run.results[1].logs.length, 1);
    expect(run.results[1].logs.single, greaterThan(run.results[0].logs.last));
    // Ids are exactly the entries the step produced, not a [start, end] range.
    expect(logs.query().where((e) => run.results[0].logs.contains(e.seq)).map((e) => e.message), <String>[
      'line 0',
      'line 1',
      'line 2',
    ]);
  });

  test('caps a step log id list to the newest 100 entries', () async {
    actions.register('flood', (args) {
      for (var i = 0; i < 150; i++) {
        logs.add(BridgeLogLevel.info, 'app', 'flood $i');
      }
      return null;
    });
    registry.registerYaml('name: flood\nsteps:\n  - run_action: { name: flood }\n');
    final run = await runFlow('flood');
    final ids = run.results.single.logs;
    expect(ids.length, 100);
    expect(ids.last, logs.nextSeq);
    expect(ids.first, logs.nextSeq - 99);
  });

  group('documented YAML shape', () {
    testWidgets('expect with widget: asserts the text inside that widget type', (tester) async {
      await tester.pumpWidget(const MaterialApp(
        home: Scaffold(
          body: Column(
            children: <Widget>[CartBadge(), Text('Laptop Pro')],
          ),
        ),
      ));
      registry.registerYaml('''
name: badge
steps:
  - expect: { widget: CartBadge, text: "1" }
''');
      final run = await pumpFlow(tester, 'badge');
      expect(run.status, 'passed');
      expect(run.results.single.args['widget'], 'CartBadge');
    });

    testWidgets('expect with widget: fails when the text is not inside it', (tester) async {
      await tester.pumpWidget(const MaterialApp(
        home: Scaffold(
          body: Column(
            children: <Widget>[CartBadge(), Text('Laptop Pro')],
          ),
        ),
      ));
      registry.registerYaml('''
name: badge_miss
steps:
  - expect: { widget: CartBadge, text: "2" }
''');
      final run = await pumpFlow(tester, 'badge_miss');
      expect(run.status, 'failed');
      expect(run.results.single.error!['code'], 'EXPECTATION_FAILED');
    });

    testWidgets('wait_until accepts the finder: wrapper', (tester) async {
      await tester.pumpWidget(const MaterialApp(
        home: Scaffold(
          body: Column(
            children: <Widget>[CartBadge(), Text('Laptop Pro')],
          ),
        ),
      ));
      registry.registerYaml('''
name: finder
steps:
  - wait_until: { finder: { text: "Laptop Pro" }, timeout: 5s }
''');
      final run = await pumpFlow(tester, 'finder');
      expect(run.status, 'passed');
    });

    testWidgets('flat wait_until and expect forms keep working', (tester) async {
      await tester.pumpWidget(const MaterialApp(
        home: Scaffold(
          body: Column(
            children: <Widget>[CartBadge(), Text('Laptop Pro')],
          ),
        ),
      ));
      registry.registerYaml('''
name: flat
steps:
  - wait_until: { text: "Laptop Pro", timeout: 1000 }
  - expect: { text: "Laptop Pro" }
''');
      final run = await pumpFlow(tester, 'flat');
      expect(run.status, 'passed');
    });
  });
}
