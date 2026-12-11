import 'package:flutter/material.dart';
import 'package:flutter_dev_bridge/src/core/event_bus.dart';
import 'package:flutter_dev_bridge/src/core/object_store.dart';
import 'package:flutter_dev_bridge/src/flows/flow_engine.dart';
import 'package:flutter_dev_bridge/src/flows/flow_registry.dart';
import 'package:flutter_dev_bridge/src/logs/log_capture.dart';
import 'package:flutter_dev_bridge/src/screen/screen_capture.dart';
import 'package:flutter_dev_bridge/src/ui/ui_driver.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets('a flow enter_text step accepts a flat key selector', (tester) async {
    final controller = TextEditingController();
    addTearDown(controller.dispose);
    var submitted = '';
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: TextField(
            key: const ValueKey('field'),
            controller: controller,
            onSubmitted: (value) => submitted = value,
          ),
        ),
      ),
    );

    final registry = FlowRegistry()
      ..registerYaml('''
name: flat_input
steps:
  - enter_text: { key: field, text: "hello flow", submit: true }
''');
    final objects = ObjectStore();
    final events = EventBus();
    final logs = LogCapture(events: events, objects: objects);
    final engine = FlowEngine(
      registry: registry,
      ui: UiDriver(),
      events: events,
      logs: logs,
      screen: ScreenCapture(),
      objects: objects,
      allowStateWrite: () => false,
    );

    final started = engine.start('flat_input', null);
    final runId = started['runId'] as String;
    for (var i = 0; i < 100 && engine.run(runId)!.status == 'running'; i++) {
      await tester.pump(const Duration(milliseconds: 50));
    }

    expect(engine.run(runId)!.status, 'passed', reason: '${engine.run(runId)!.toJson()}');
    expect(controller.text, 'hello flow');
    expect(submitted, 'hello flow');
  });
}
